/**
 * @file ProxyStateManager
 * @description Manages proxy state persistence and retrieval
 *
 * This module centralizes all state management logic, including:
 * - Reading and writing proxy state to global storage
 * - In-memory fallback when storage fails (Requirement 3.2)
 * - Migration from legacy settings (Requirement 3.3)
 * - State validation and helper methods
 */

import * as vscode from 'vscode';
import { ProxyMode, ProxyState, IProxyStateManager, StateCommitResult, stateRevision } from './types';
import { Logger } from '../utils/Logger';
import { I18nManager } from '../i18n/I18nManager';
import {
    deriveAuthRequiredProxyUrls,
    deriveRequiresAuth,
    getProxyPublicUrl,
    hasProxyCredentials,
    sanitizeProxyStateForPersistence
} from '../utils/ProxyStateSanitizer';
import {
    buildProxyUrlWithCredentials,
    credentialsFromProcessEnv,
    ProxyCredentialStore
} from '../security/ProxyCredentialStore';
import { V3MigrationService, LEGACY_MANUAL_PROXY_SECRET_KEY } from './V3MigrationService';
import { tryCanonicalizeProxyUrl } from '../utils/ProxyUrlUtils';

/** Rebuilds the credential-bearing URL stored for a public URL, or `undefined`. */
type PublicUrlReader = (publicUrl: string) => Promise<string | undefined>;

/**
 * How often getState() hydrates again because a write landed while it waited
 * on SecretStorage. Each repeat needs another completed write, so the bound is
 * only reached under a continuous stream of commits.
 */
const MAX_READ_ATTEMPTS = 5;

const SYSTEM_URL_FIELDS = ['autoProxyUrl', 'autoHttpProxyUrl', 'autoHttpsProxyUrl'] as const;
const DERIVED_URL_FIELDS = [...SYSTEM_URL_FIELDS, 'fallbackProxyUrl', 'lastSystemProxyUrl'] as const;

/**
 * ProxyStateManager handles all proxy state operations
 *
 * Requirement 3.1: Centralized state management
 * Requirement 3.2: Automatic in-memory fallback on storage failure
 * Requirement 3.3: Transparent migration from legacy settings
 */
export class ProxyStateManager implements IProxyStateManager {
    private inMemoryState: ProxyState | null = null;
    private readonly credentialStore: ProxyCredentialStore;
    /**
     * Counts completed writes of the state (#130). A read that hydrated across
     * an await compares it before caching its result: a hydrated copy of the
     * state from before a commit must not replace that commit.
     */
    private writeGeneration = 0;
    /**
     * Writes run one at a time (#130), so the revision check of commitState and
     * the write it guards cannot interleave with another write.
     */
    private writeQueue: Promise<void> = Promise.resolve();

    constructor(private context: vscode.ExtensionContext) {
        this.credentialStore = new ProxyCredentialStore(context.secrets);
    }

    /**
     * Get the current proxy state
     *
     * Requirement 3.2: Returns in-memory fallback if available
     * Requirement 3.3: Migrates from old settings if needed
     *
     * @returns {Promise<ProxyState>} Current proxy state
     */
    async getState(): Promise<ProxyState> {
        await new V3MigrationService(this.context).migrateIfNeeded();

        // Hydration waits on SecretStorage. A write that completes meanwhile
        // makes this read's result a copy of the state before that write, so it
        // is neither cached nor saved; the read starts over from the new state.
        for (let attempt = 1; ; attempt++) {
            const generation = this.writeGeneration;
            const read = await this.readStateOnce(generation);
            if (this.writeGeneration === generation || attempt >= MAX_READ_ATTEMPTS) {
                return read;
            }
        }
    }

    /**
     * One read. Its side effects (the in-memory cache of the hydrated state,
     * the legacy-mode save, the scrub) happen only while no write has completed
     * since `generation` was read.
     */
    private async readStateOnce(generation: number): Promise<ProxyState> {
        const unchanged = () => this.writeGeneration === generation;

        // If we have an in-memory fallback state, use it
        if (this.inMemoryState) {
            const hydratedState = await this.hydrateStateForRuntime(this.inMemoryState);
            const migratedState = this.migrateManualModeToAuto(hydratedState);
            if (unchanged()) {
                this.inMemoryState = { ...migratedState };
            }
            return migratedState;
        }

        const state = this.context.globalState.get<ProxyState>('proxyState');
        if (!state) {
            // Migrate from old settings
            const migratedState = await this.migrateOldSettings();
            const normalizedState = this.migrateManualModeToAuto(migratedState);
            if (normalizedState.mode !== migratedState.mode) {
                await this.saveStateIf(unchanged, normalizedState);
            }
            return normalizedState;
        }
        const hydratedState = await this.hydrateStateForRuntime(state);
        const migratedState = this.migrateManualModeToAuto(hydratedState);
        if (migratedState.mode !== hydratedState.mode) {
            await this.saveStateIf(unchanged, migratedState);
            return migratedState;
        }

        await this.scrubPersistedStateIfNeeded(state, unchanged);
        return migratedState;
    }

    /**
     * Save proxy state to global storage
     *
     * Requirement 3.2: Falls back to in-memory storage on failure
     *
     * @param {ProxyState} state - State to save
     */
    async saveState(state: ProxyState): Promise<void> {
        await this.saveStateIf(() => true, state);
    }

    private saveStateIf(condition: () => boolean, state: ProxyState): Promise<void> {
        return this.serializeWrite(async () => {
            if (condition()) {
                await this.writeState({ ...state, revision: this.nextRevision(state) });
            }
        });
    }

    /**
     * Revision-checked write (issue #17). A snapshot derived from N is rejected
     * once N+1 has already been committed, so a late retry cannot roll disk back.
     */
    async commitState(expectedRevision: number, next: ProxyState): Promise<StateCommitResult> {
        return this.serializeWrite<StateCommitResult>(async () => {
            const current = this.readStoredState();
            const currentRevision = current ? stateRevision(current) : 0;
            if (currentRevision !== expectedRevision) {
                return { kind: 'superseded', current: current ?? next };
            }

            const revision = expectedRevision + 1;
            const committed: ProxyState = { ...next, revision };
            await this.writeState(committed);
            return { kind: 'committed', revision, state: committed };
        });
    }

    /**
     * Runs `write` after every write queued before it has settled. A write
     * must not wait on another queued write from inside the queue.
     */
    private serializeWrite<T>(write: () => Promise<T>): Promise<T> {
        const result = this.writeQueue.then(write);
        this.writeQueue = result.then(() => undefined, () => undefined);
        return result;
    }

    private nextRevision(state: ProxyState): number {
        const persisted = this.readStoredState();
        return Math.max(persisted ? stateRevision(persisted) : 0, stateRevision(state)) + 1;
    }

    private readStoredState(): ProxyState | undefined {
        return this.inMemoryState ?? this.context.globalState.get<ProxyState>('proxyState');
    }

    private async writeState(state: ProxyState): Promise<void> {
        // Complete a manual edit before retiring the old address. A failed
        // rotation/removal must reach the command, outside the memento fallback.
        await this.persistManualProxySecret(state.manualProxyUrl);
        await this.reconcileManualCredentials(state);
        try {
            await this.persistDerivedProxySecrets(state);
            const persisted = this.sanitizeStateForPersistence(state);
            await this.context.globalState.update('proxyState', persisted);
            // Keep the full state only in memory for the current session. Persistent state is sanitized.
            this.inMemoryState = this.withDerivedRequiresAuth(state);
            this.writeGeneration++;
        } catch (error) {
            // Requirement 3.2: Log error and continue with in-memory state
            Logger.error('Failed to write proxy state to global storage:', error);
            Logger.log('Continuing with in-memory state as fallback');
            this.inMemoryState = this.withDerivedRequiresAuth(state);
            this.writeGeneration++;

            // Notify user about the issue (only if vscode.window is available)
            try {
                const i18n = I18nManager.getInstance();
                vscode.window.showWarningMessage(
                    i18n.t('warning.unableToPersist'),
                    i18n.t('action.ok')
                );
            } catch (notificationError) {
                // In test environment, vscode.window may not be available
                Logger.log('Unable to show warning message (test environment)');
            }
        }
    }

    /**
     * Get the active proxy URL based on current mode
     *
     * @param {ProxyState} state - Current proxy state
     * @returns {string} Active proxy URL or empty string
     */
    getActiveProxyUrl(state: ProxyState): string {
        switch (state.mode) {
            case ProxyMode.Auto:
                if (state.autoModeOff === true) {
                    return '';
                }
                return state.autoProxyUrl || '';
            case ProxyMode.Manual:
                return state.manualProxyUrl || '';
            default:
                return '';
        }
    }

    /**
     * Get the next mode in the cycle: Off -> Auto -> Off
     * Legacy Manual states are migrated to Auto when loaded; if encountered at
     * runtime, they also move to Auto on the next toggle.
     *
     * @param {ProxyMode} currentMode - Current proxy mode
     * @returns {ProxyMode} Next mode in the cycle
     */
    getNextMode(currentMode: ProxyMode): ProxyMode {
        switch (currentMode) {
            case ProxyMode.Off:
            case ProxyMode.Manual:
                return ProxyMode.Auto;
            case ProxyMode.Auto:
                return ProxyMode.Off;
            default:
                return ProxyMode.Off;
        }
    }

    /**
     * Migrate from old settings format to new ProxyState format
     *
     * Requirement 3.3: Transparent migration from legacy settings
     *
     * @returns {Promise<ProxyState>} Migrated state
     */
    private async migrateOldSettings(): Promise<ProxyState> {
        const oldEnabled = this.context.globalState.get<boolean>('proxyEnabled', false);
        const config = vscode.workspace.getConfiguration('otakProxy');
        const manualUrl = await this.normalizeConfiguredManualProxyUrl(config.get<string>('proxyUrl', ''));

        return {
            mode: oldEnabled && manualUrl ? ProxyMode.Manual : ProxyMode.Off,
            manualProxyUrl: manualUrl,
            autoProxyUrl: undefined,
            lastSystemProxyCheck: undefined,
            gitConfigured: undefined,
            vscodeConfigured: undefined,
            npmConfigured: undefined,
            pipConfigured: undefined,
            systemProxyDetected: undefined,
            lastError: undefined
        };
    }

    private migrateManualModeToAuto(state: ProxyState): ProxyState {
        if (state.mode !== ProxyMode.Manual) {
            return state;
        }

        return {
            ...state,
            mode: ProxyMode.Auto
        };
    }

    /**
     * One hydration pass. Every SecretStorage read of a credential goes through
     * `reconstruct`, which reads each public URL at most once per pass: the
     * auto, split, fallback and last-system fields often name the same proxy.
     * The memo lives and dies with this pass (no cross-call cache, so it cannot
     * go stale). It is correct because the pass is sequential and its only
     * write, `normalizeConfiguredManualProxyUrl` storing a credential-bearing
     * setting, completes before the first read; a switch to `Promise.all`, or a
     * write after the first read, would need a new argument. A failed read
     * resolves to `undefined` (`ProxyCredentialStore.getJson`), so a memoized
     * promise never rejects.
     */
    private async hydrateStateForRuntime(state: ProxyState): Promise<ProxyState> {
        const reads = new Map<string, Promise<string | undefined>>();
        const reconstruct = (publicUrl: string): Promise<string | undefined> => {
            let read = reads.get(publicUrl);
            if (!read) {
                read = this.credentialStore.reconstructProxyUrl(publicUrl);
                reads.set(publicUrl, read);
            }
            return read;
        };
        const withManual = await this.hydrateManualProxyUrl(state, reconstruct);
        const next = { ...withManual };
        const hydratedAuto = await this.hydrateProxyUrl(withManual.autoProxyUrl, reconstruct);
        const hydratedAutoHttp = await this.hydrateProxyUrl(withManual.autoHttpProxyUrl, reconstruct);
        const hydratedAutoHttps = await this.hydrateProxyUrl(withManual.autoHttpsProxyUrl, reconstruct);
        const hydratedFallback = await this.hydrateProxyUrl(withManual.fallbackProxyUrl, reconstruct);
        const hydratedLastSystem = await this.hydrateProxyUrl(withManual.lastSystemProxyUrl, reconstruct);
        if (hydratedAuto !== withManual.autoProxyUrl) {
            next.autoProxyUrl = hydratedAuto;
        }
        if (hydratedAutoHttp !== withManual.autoHttpProxyUrl) {
            next.autoHttpProxyUrl = hydratedAutoHttp;
        }
        if (hydratedAutoHttps !== withManual.autoHttpsProxyUrl) {
            next.autoHttpsProxyUrl = hydratedAutoHttps;
        }
        if (hydratedFallback !== withManual.fallbackProxyUrl) {
            next.fallbackProxyUrl = hydratedFallback;
        }
        if (hydratedLastSystem !== withManual.lastSystemProxyUrl) {
            next.lastSystemProxyUrl = hydratedLastSystem;
        }
        return this.withDerivedRequiresAuth(next);
    }

    private async hydrateManualProxyUrl(state: ProxyState, reconstruct: PublicUrlReader): Promise<ProxyState> {
        const config = vscode.workspace.getConfiguration('otakProxy');
        const configuredManualUrl = await this.normalizeConfiguredManualProxyUrl(config.get<string>('proxyUrl', ''));

        if (state.manualProxyUrl && hasProxyCredentials(state.manualProxyUrl)) {
            return state;
        }

        // Without a manual URL in the state or the setting, both branches below
        // return the state unchanged whatever the SecretStorage values are, so
        // nothing is read. The legacy key is not skipped any other way: a delete
        // that failed during the v3 migration, or an older window, can leave it
        // behind even when the journal says "completed".
        if (!state.manualProxyUrl && !configuredManualUrl) {
            return state;
        }

        const configuredPublicUrl = getProxyPublicUrl(configuredManualUrl);
        const statePublicUrl = getProxyPublicUrl(state.manualProxyUrl);
        const secretManualUrl = await this.getManualProxySecret(statePublicUrl || configuredPublicUrl, reconstruct);
        const secretPublicUrl = getProxyPublicUrl(secretManualUrl);

        if (secretManualUrl && statePublicUrl && secretPublicUrl === statePublicUrl) {
            return {
                ...state,
                manualProxyUrl: secretManualUrl
            };
        }

        if (configuredManualUrl && (!state.manualProxyUrl || state.manualProxyUrl === configuredPublicUrl)) {
            return {
                ...state,
                manualProxyUrl: secretManualUrl && secretPublicUrl === configuredPublicUrl
                    ? secretManualUrl
                    : configuredManualUrl
            };
        }

        return state;
    }

    private async hydrateProxyUrl(url: string | undefined, reconstruct: PublicUrlReader): Promise<string | undefined> {
        if (!url || hasProxyCredentials(url)) {
            return url;
        }

        const publicUrl = getProxyPublicUrl(url) || url;
        const reconstructed = await reconstruct(publicUrl);
        if (reconstructed) {
            return reconstructed;
        }

        const envCredentials = credentialsFromProcessEnv(publicUrl);
        if (envCredentials) {
            return buildProxyUrlWithCredentials(publicUrl, envCredentials);
        }

        return url;
    }

    private sanitizeStateForPersistence(state: ProxyState): ProxyState {
        return sanitizeProxyStateForPersistence(this.withDerivedRequiresAuth(state));
    }

    private withDerivedRequiresAuth(state: ProxyState): ProxyState {
        const next = { ...state };
        if (deriveRequiresAuth(state)) {
            next.requiresAuth = true;
        } else {
            delete next.requiresAuth;
        }
        const authRequiredProxyUrls = deriveAuthRequiredProxyUrls(state);
        if (authRequiredProxyUrls) {
            next.authRequiredProxyUrls = authRequiredProxyUrls;
        } else {
            delete next.authRequiredProxyUrls;
        }
        return next;
    }

    /**
     * The same manual login is copied into the live fallback and may also be
     * present in historical fields. Reconcile the private write snapshot so a
     * later bookkeeping save cannot bring a superseded login back (#193).
     */
    private async reconcileManualCredentials(state: ProxyState): Promise<void> {
        const manual = state.manualProxyUrl;
        if (manual === undefined) {
            return;
        }
        const current = getProxyPublicUrl(manual);
        if (manual && hasProxyCredentials(manual) && state.usingFallbackProxy) {
            for (const field of DERIVED_URL_FIELDS) {
                if (getProxyPublicUrl(state[field]) === current) {
                    state[field] = manual;
                }
            }
        }

        // The first edit may precede the first state save. The command updates
        // the credential-free setting only after its state commit succeeds.
        const previous = getProxyPublicUrl(this.readStoredState()?.manualProxyUrl ??
            vscode.workspace.getConfiguration('otakProxy').get<string>('proxyUrl', ''));
        if (!previous || previous === current) {
            return;
        }
        // An independently active system route still needs its address key.
        if (state.mode === ProxyMode.Auto && !state.autoModeOff && !state.usingFallbackProxy &&
            SYSTEM_URL_FIELDS.some(field => getProxyPublicUrl(state[field]) === previous)) {
            return;
        }
        try {
            await this.credentialStore.deleteCredentialsForPublicUrl(previous);
        } catch {
            throw new Error('Failed to forget the previous manual proxy credentials');
        }
        // Keep the address and its existing authentication requirement until
        // detection chooses a route. Never silently apply it without a login.
        for (const field of DERIVED_URL_FIELDS) {
            const url = state[field];
            if (url && hasProxyCredentials(url) && getProxyPublicUrl(url) === previous) {
                state[field] = previous;
            }
        }
    }

    private async persistDerivedProxySecrets(state: ProxyState): Promise<void> {
        // One SecretStorage key per address. Use the same priority as v3
        // migration: explicit manual credentials, active routes, then history.
        const seen = new Set<string>();
        if (state.manualProxyUrl && hasProxyCredentials(state.manualProxyUrl)) {
            seen.add(getProxyPublicUrl(state.manualProxyUrl)!);
        }
        for (const field of DERIVED_URL_FIELDS) {
            const url = state[field];
            if (!url || !hasProxyCredentials(url)) {
                continue;
            }
            const address = getProxyPublicUrl(url);
            if (!address || seen.has(address)) {
                continue;
            }
            seen.add(address);
            try {
                await this.credentialStore.storeFromProxyUrl(url);
            } catch (error) {
                Logger.warn('Failed to store proxy credentials in secret storage:', error);
            }
        }
    }

    private async scrubPersistedStateIfNeeded(state: ProxyState, unchanged: () => boolean): Promise<void> {
        const sanitizedState = this.sanitizeStateForPersistence(state);
        if (JSON.stringify(sanitizedState) === JSON.stringify(state)) {
            return;
        }

        // Queued with the writes: the scrub rewrites the persisted state it
        // read, so it must not land on top of a write that completed since.
        await this.serializeWrite(async () => {
            if (!unchanged()) {
                return;
            }
            try {
                await this.persistManualProxySecret(state.manualProxyUrl);
                await this.persistDerivedProxySecrets(state);
                await this.context.globalState.update('proxyState', sanitizedState);
            } catch (error) {
                Logger.warn('Failed to scrub proxy credentials from persisted state:', error);
            }
        });
    }

    /**
     * Bring a configured `otakProxy.proxyUrl` value into the state (#108). The
     * setting goes through the same validation and canonicalization as every
     * other URL entry point: an invalid value is ignored (returns '', nothing
     * is written), a valid value continues in canonical form, and a
     * credential-bearing one is stored in SecretStorage with the settings
     * rewritten without credentials. No logging here: this runs on every
     * getState(); activation logs an invalid setting once.
     */
    private async normalizeConfiguredManualProxyUrl(configuredManualUrl: string): Promise<string> {
        if (!configuredManualUrl) {
            return '';
        }

        const canonicalUrl = tryCanonicalizeProxyUrl(configuredManualUrl);
        if (!canonicalUrl) {
            return '';
        }

        if (!hasProxyCredentials(canonicalUrl)) {
            return canonicalUrl;
        }

        await this.storeManualProxySecret(canonicalUrl);
        const publicUrl = getProxyPublicUrl(canonicalUrl) || canonicalUrl;

        try {
            await vscode.workspace.getConfiguration('otakProxy').update(
                'proxyUrl',
                publicUrl,
                vscode.ConfigurationTarget.Global
            );
        } catch (error) {
            Logger.warn('Failed to remove proxy credentials from configuration:', error);
        }

        return canonicalUrl;
    }

    private async persistManualProxySecret(manualProxyUrl: string | undefined): Promise<void> {
        if (!manualProxyUrl) {
            await this.deleteManualProxySecret();
            return;
        }

        if (hasProxyCredentials(manualProxyUrl)) {
            const stored = await this.credentialStore.storeFromProxyUrl(manualProxyUrl);
            if (!stored && this.readStoredState()?.manualProxyUrl !== manualProxyUrl) {
                throw new Error('Failed to save the new manual proxy credentials');
            }
            return;
        }

        const existing = await this.getManualProxySecret();
        if (existing && getProxyPublicUrl(existing) !== getProxyPublicUrl(manualProxyUrl)) {
            await this.deleteManualProxySecret();
        }
    }

    private async getManualProxySecret(
        publicUrl?: string,
        reconstruct: PublicUrlReader = url => this.credentialStore.reconstructProxyUrl(url)
    ): Promise<string | undefined> {
        if (publicUrl) {
            const reconstructed = await reconstruct(publicUrl);
            if (reconstructed) {
                return reconstructed;
            }
        }

        return await this.getLegacyManualProxySecret();
    }

    private async getLegacyManualProxySecret(): Promise<string | undefined> {
        const secrets = this.context.secrets;
        if (!secrets || typeof secrets.get !== 'function') {
            return undefined;
        }
        try {
            return await secrets.get(LEGACY_MANUAL_PROXY_SECRET_KEY);
        } catch (error) {
            Logger.warn('Failed to read proxy credentials from secret storage:', error);
            return undefined;
        }
    }

    private async storeManualProxySecret(manualProxyUrl: string): Promise<void> {
        const secrets = this.context.secrets;
        if (!secrets || typeof secrets.store !== 'function') {
            Logger.warn('Secret storage is not available; proxy credentials cannot be stored securely.');
            return;
        }
        try {
            await this.credentialStore.storeFromProxyUrl(manualProxyUrl);
        } catch (error) {
            Logger.warn('Failed to store proxy credentials in secret storage:', error);
        }
    }

    private async deleteManualProxySecret(): Promise<void> {
        const secrets = this.context.secrets;
        if (!secrets || typeof secrets.delete !== 'function') {
            return;
        }
        try {
            await secrets.delete(LEGACY_MANUAL_PROXY_SECRET_KEY);
        } catch (error) {
            Logger.warn('Failed to delete proxy credentials from secret storage:', error);
        }
    }
}
