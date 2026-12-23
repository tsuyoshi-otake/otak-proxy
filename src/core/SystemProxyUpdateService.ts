import * as vscode from 'vscode';
import { ProxyConnectionTester } from '../monitoring/ProxyConnectionTester';
import { Logger } from '../utils/Logger';
import {
    assignDetectedProxyToState,
    clearDetectedSplitFields,
    splitApplyOptionsFromState,
    splitRoutingIdentity,
    withStoredDetectionCredentials
} from '../config/DetectedProxyValue';
import { isUnsupportedAutoConfig, type ProxyDetectionWithSource } from '../config/SystemProxyDetector';
import { unsupportedAutoConfigKindLabel } from '../diagnostics/unsupportedAutoConfig';
import { detectSystemProxySettingsWithSource, proxyEndpointVerdict, type ProxyEndpointVerdict } from '../utils/ProxyUtils';
import { clearPendingThenPublish, newConvergencePendingToken } from './ApplyConvergence';
import { InitializerContext } from './ExtensionInitializerTypes';
import { commitUnlessStale, publishUnlessStale } from './GenerationFence';
import { LogicalGeneration, captureLogicalGeneration, isStaleGeneration, sameLogicalIdentity } from './LogicalGeneration';
import { applyProxyThroughContext } from './ProxyApplyInvoker';
import { showFallbackProxy } from './ProxyApplierNotifications';
import { AppliedProxySource, FallbackRetestOutcome, ProxyMode, ProxyState, SystemProxyCheckOutcome } from './types';
import { setRequiresAuthFromLiveUrls } from '../utils/ProxyStateSanitizer';
import { waitForDetection } from '../utils/SystemProxyDetectionUtils';

/**
 * What `resolveManualFallback` made of the manual fallback: it took over
 * ('engaged'), Auto is OFF without it ('autoOff': it was refused, or it is not
 * proven where Auto: OFF needs proof), or there is none to consider
 * ('notConfigured').
 */
export type ManualFallbackOutcome = 'engaged' | 'autoOff' | 'notConfigured';

/**
 * Whether a manual fallback whose test showed `verdict` takes over from `state`.
 *
 * Auto: OFF was entered because an endpoint did not answer, so only proof that
 * the fallback answers (`alive`) leaves it. A DNS failure or a timeout before
 * any connection (`unknown`) proves nothing: engaging on it wrote the fallback
 * to every target on a network where it cannot be reached (#158).
 * From any other state a fallback that is not refused takes over: a flaky
 * network must not keep it from engaging (#67), and an engaged fallback keeps
 * working through a test that proves nothing (#97).
 */
function fallbackEngages(state: ProxyState, verdict: ProxyEndpointVerdict): boolean {
    return verdict === 'alive' || (verdict === 'unknown' && state.autoModeOff !== true);
}

export class SystemProxyUpdateService {
    private toggleDetection?: { signal: AbortSignal; result: Promise<ProxyDetectionWithSource> };
    constructor(
        private readonly context: InitializerContext,
        private readonly getConnectionTester: () => ProxyConnectionTester | null
    ) {}

    /**
     * Check and update system proxy.
     */
    async checkAndUpdateSystemProxy(signal?: AbortSignal): Promise<SystemProxyCheckOutcome> {
        const stateBeforeDetection = await this.context.proxyStateManager.getState();
        signal?.throwIfAborted();

        const now = Date.now();
        if (this.shouldSkipRecentManualCheck(stateBeforeDetection, now)) {
            return 'completed';
        }

        const started = captureLogicalGeneration(stateBeforeDetection);
        const detected = signal
            ? await waitForDetection(signal, () => this.detectForToggle(signal))
            : await detectSystemProxySettingsWithSource();
        signal?.throwIfAborted();
        if (detected.kind === 'unknown') {
            // The query failed, so nothing is known: keep the stored proxy, the
            // fallback flags and the targets as they are, and do not stamp the
            // check time (the next trigger asks the OS again).
            Logger.warn('System proxy detection failed; keeping the last known proxy state');
            return 'detectionFailed';
        }
        const detectedProxy = detected.proxyUrl;
        const detectedSource: AppliedProxySource | undefined = detected.source ?? undefined;
        // Detection can wait on several external sources. Re-read after it so a
        // newer toggle/sync decision owns finalization instead of being overwritten
        // by the stale pre-detection snapshot (#17, #27).
        const state = await this.context.proxyStateManager.getState();
        signal?.throwIfAborted();
        if (isStaleGeneration(started, state)) {
            if (stateBeforeDetection.mode === ProxyMode.Off) {
                return 'superseded';
            }
            if (state.mode !== ProxyMode.Auto) {
                await this.saveDetectedProxyForNonAutoMode(
                    captureLogicalGeneration(state),
                    state,
                    detected,
                    detectedSource
                );
            }
            return 'completed';
        }
        state.lastSystemProxyCheck = now;
        state.systemProxyDetected = !!detectedProxy || isUnsupportedAutoConfig(detected);

        if (state.mode === ProxyMode.Auto) {
            await this.updateAutoProxyState(started, state, detected, detectedSource, signal);
            return 'completed';
        }

        const adopted = await this.saveDetectedProxyForNonAutoMode(started, state, detected, detectedSource);
        return adopted ? 'completed' : 'superseded';
    }

    /** Keep at most one OS query in flight. A cancelled turn may still own
     * that slot, but its observation cannot authorize a new Auto request. */
    private async detectForToggle(signal: AbortSignal): Promise<ProxyDetectionWithSource> {
        if (this.toggleDetection?.signal.aborted) {
            await this.toggleDetection.result.catch(() => undefined);
            signal.throwIfAborted();
        }
        this.toggleDetection ??= {
            signal,
            result: detectSystemProxySettingsWithSource().finally(() => { this.toggleDetection = undefined; })
        };
        return this.toggleDetection.result;
    }

    private shouldSkipRecentManualCheck(state: ProxyState, now: number): boolean {
        return Boolean(
            state.mode === ProxyMode.Manual &&
            // The remembered fallback is not a system detection. Treating it
            // as one would write it before the toggle's reachability check.
            !state.usingFallbackProxy &&
            state.lastSystemProxyCheck &&
            (now - state.lastSystemProxyCheck) < 300000 &&
            state.autoProxyUrl
        );
    }

    private async updateAutoProxyState(
        started: LogicalGeneration,
        state: ProxyState,
        detected: ProxyDetectionWithSource,
        detectedSource: AppliedProxySource | undefined,
        signal?: AbortSignal
    ): Promise<void> {
        const previous = { ...state };
        const previousProxy = previous.autoProxyUrl;
        const wasAutoModeOff = state.autoModeOff === true;
        const previousKind = state.lastDetectionKind;
        const detectedProxy = detected.proxyUrl;

        if (detectedProxy) {
            this.applyDetectedProxyState(state, detected, detectedSource);
        } else if (isUnsupportedAutoConfig(detected)) {
            await this.applyUnsupportedAutoConfigState(state, detected, signal);
            signal?.throwIfAborted();
            if (!state.usingFallbackProxy) {
                await this.saveAndPublishState(started, state);
                this.notifyUnsupportedAutoConfig(state, previousKind);
                this.context.updateStatusBar?.(await this.context.proxyStateManager.getState());
                return;
            }
        } else {
            this.clearAutoConfigMetadata(state);
            await this.applyFallbackProxyState(state, signal);
            signal?.throwIfAborted();
        }

        // The stored URLs carry the credentials of their addresses, the detected
        // ones do not: that alone is no change (#180).
        const comparable = withStoredDetectionCredentials(state, previous);
        if (
            previousProxy === comparable.autoProxyUrl &&
            splitRoutingIdentity(previous) === splitRoutingIdentity(comparable) &&
            !wasAutoModeOff &&
            !this.hasKnownConvergenceFailure(state, Boolean(state.autoProxyUrl)) &&
            !this.shouldEnsureDisabledProxy(state)
        ) {
            await this.saveAndPublishState(started, state);
            return;
        }

        await this.saveAndApplyAutoProxyState(started, state, previousProxy);
    }

    private applyDetectedProxyState(
        state: ProxyState,
        detected: ProxyDetectionWithSource,
        detectedSource: AppliedProxySource | undefined
    ): void {
        assignDetectedProxyToState(state, detected);
        state.autoModeOff = false;
        state.usingFallbackProxy = false;
        state.fallbackProxyUrl = undefined;
        state.lastDetectionSource = detectedSource;
        state.lastDetectionKind = detected.kind ?? 'singleProxy';
        state.lastDetectionCapability = detected.capability ?? 'supported';
        setRequiresAuthFromLiveUrls(state);
    }

    private async applyUnsupportedAutoConfigState(
        state: ProxyState,
        detected: ProxyDetectionWithSource,
        signal?: AbortSignal
    ): Promise<void> {
        state.systemProxyDetected = true;
        state.lastDetectionKind = detected.kind;
        state.lastDetectionCapability = detected.capability;
        state.lastDetectionSource = detected.source ?? undefined;
        clearDetectedSplitFields(state);

        const config = vscode.workspace.getConfiguration('otakProxy');
        const fallbackEnabled = config.get<boolean>('enableFallback', true);

        if (fallbackEnabled && state.manualProxyUrl && fallbackEngages(state, await this.testFallback(state.manualProxyUrl, signal))) {
            // The fallback taking over leaves Auto: OFF only on proof that it answers (#97, #158).
            state.autoModeOff = false;
            state.autoProxyUrl = state.manualProxyUrl;
            state.usingFallbackProxy = true;
            state.fallbackProxyUrl = state.manualProxyUrl;
            setRequiresAuthFromLiveUrls(state);
            Logger.log(`Ignoring unsupported auto-config (${detected.kind}); using fallback proxy`);
            return;
        }

        // A PAC/WPAD is not resolved and no fallback took over: nothing proves the
        // endpoint Auto: OFF removed is back, so Auto: OFF stays (only a state
        // that was not OFF is normalized to `false`).
        state.autoModeOff = state.autoModeOff === true;
        state.usingFallbackProxy = false;
        state.fallbackProxyUrl = undefined;
        setRequiresAuthFromLiveUrls(state);
        Logger.log(`System auto-config detected but unsupported (${detected.kind})`);
    }

    private clearAutoConfigMetadata(state: ProxyState): void {
        state.lastDetectionKind = 'direct';
        state.lastDetectionCapability = 'supported';
    }

    private notifyUnsupportedAutoConfig(
        state: ProxyState,
        previousKind: ProxyState['lastDetectionKind']
    ): void {
        if (previousKind === 'pac' || previousKind === 'wpad') {
            return;
        }
        this.context.userNotifier.showWarning(
            'warning.unsupportedAutoConfig',
            { kind: unsupportedAutoConfigKindLabel(state.lastDetectionKind) }
        );
    }

    private async saveAndApplyAutoProxyState(
        started: LogicalGeneration,
        state: ProxyState,
        previousProxy: string | undefined
    ): Promise<ProxyState> {
        const pendingToken = newConvergencePendingToken();
        const pending = await commitUnlessStale(this.context.proxyStateManager, started, 'detection', current => ({
            ...current,
            ...state,
            revision: current.revision,
            convergencePending: true,
            convergencePendingToken: pendingToken
        }));
        if (pending === 'stale') {
            return this.context.proxyStateManager.getState();
        }

        const activeProxyUrl = state.autoProxyUrl || '';
        const applied = await applyProxyThroughContext(
            this.context,
            activeProxyUrl,
            Boolean(activeProxyUrl),
            activeProxyUrl ? splitApplyOptionsFromState(state) : { silent: true }
        );

        // The pending flag carries this apply's token: the bounded clear
        // publishes the post-apply state, and a foreign flag another apply
        // committed meanwhile is left to its owner (#135).
        await clearPendingThenPublish(this.context, 'detection', state, pendingToken);
        const published = await this.context.proxyStateManager.getState();
        if (applied && !published.convergencePending && !published.lastError && !published.applyBlocked &&
            sameLogicalIdentity(
                captureLogicalGeneration(withStoredDetectionCredentials(state, published)),
                captureLogicalGeneration(published)
            )) {
            this.notifyAutoProxyChange(state, previousProxy);
        }
        this.context.updateStatusBar?.(published);
        return published;
    }

    private shouldEnsureDisabledProxy(state: ProxyState): boolean {
        return !state.autoProxyUrl && state.autoModeOff === true && !state.usingFallbackProxy;
    }

    private hasKnownConvergenceFailure(state: ProxyState, enabled: boolean): boolean {
        const observed = [
            state.gitConfigured,
            state.vscodeConfigured,
            state.npmConfigured,
            state.pipConfigured,
            state.terminalEnvConfigured
        ];
        return observed.some(value => typeof value === 'boolean' && value !== enabled);
    }

    private notifyAutoProxyChange(state: ProxyState, previousProxy: string | undefined): void {
        if (state.autoProxyUrl && !state.usingFallbackProxy) {
            this.context.userNotifier.showSuccess(
                'message.systemProxyChanged',
                { url: this.context.sanitizer.maskPassword(state.autoProxyUrl) }
            );
            return;
        }

        if (state.usingFallbackProxy && state.autoProxyUrl) {
            showFallbackProxy(this.context.userNotifier, state, this.context.sanitizer.maskPassword(state.autoProxyUrl));
            return;
        }

        if (previousProxy) {
            this.context.userNotifier.showSuccess('message.systemProxyRemoved');
        }
    }

    private async saveDetectedProxyForNonAutoMode(
        started: LogicalGeneration,
        state: ProxyState,
        detected: ProxyDetectionWithSource,
        detectedSource: AppliedProxySource | undefined
    ): Promise<boolean> {
        if (state.usingFallbackProxy) {
            state.autoProxyUrl = undefined;
            state.usingFallbackProxy = false;
            state.fallbackProxyUrl = undefined;
        }
        if (isUnsupportedAutoConfig(detected)) {
            // Off has no active route to preserve. A remembered URL is not
            // a proxy selected by this PAC/WPAD.
            if (state.mode === ProxyMode.Off) {
                state.autoProxyUrl = undefined;
            }
            state.lastDetectionSource = detected.source ?? undefined;
            state.lastDetectionKind = detected.kind;
            state.lastDetectionCapability = detected.capability;
            clearDetectedSplitFields(state);
        } else if (detected.proxyUrl) {
            assignDetectedProxyToState(state, detected);
            state.lastDetectionSource = detectedSource;
            state.lastDetectionKind = detected.kind ?? 'singleProxy';
            state.lastDetectionCapability = detected.capability ?? 'supported';
        } else {
            state.autoProxyUrl = undefined;
            state.lastDetectionSource = undefined;
            state.lastDetectionKind = 'direct';
            state.lastDetectionCapability = 'supported';
            clearDetectedSplitFields(state);
        }
        setRequiresAuthFromLiveUrls(state);
        return this.saveAndPublishState(started, state);
    }

    private async saveAndPublishState(started: LogicalGeneration, state: ProxyState): Promise<boolean> {
        const outcome = await commitUnlessStale(this.context.proxyStateManager, started, 'detection', current => ({
            ...current,
            lastSystemProxyCheck: state.lastSystemProxyCheck,
            systemProxyDetected: state.systemProxyDetected,
            autoProxyUrl: state.autoProxyUrl,
            lastDetectionSource: state.lastDetectionSource,
            autoModeOff: state.autoModeOff,
            usingFallbackProxy: state.usingFallbackProxy,
            fallbackProxyUrl: state.fallbackProxyUrl,
            requiresAuth: state.requiresAuth,
            autoProxyKind: state.autoProxyKind,
            autoHttpProxyUrl: state.autoHttpProxyUrl,
            autoHttpsProxyUrl: state.autoHttpsProxyUrl,
            detectedBypass: state.detectedBypass,
            lastDetectionKind: state.lastDetectionKind,
            lastDetectionCapability: state.lastDetectionCapability
        }));
        if (outcome === 'stale') {
            return false;
        }

        const current = await this.context.proxyStateManager.getState();
        await publishUnlessStale(
            this.context.publishProxyState,
            captureLogicalGeneration(current),
            'detection',
            current
        );
        return true;
    }

    /**
     * Auto's rule for "no system proxy": use the manual URL when fallback is
     * enabled and it takes over (`fallbackEngages`), otherwise turn Auto OFF.
     * Startup detection and the monitor's proxyChanged path both resolve
     * through here, so a proxy lost mid-session (VPN disconnect) ends up where
     * a proxy missing at startup would (#85).
     *
     * Mutates `state` for 'engaged' and 'autoOff'. 'notConfigured' leaves it
     * untouched: each caller keeps its own no-fallback behavior.
     */
    async resolveManualFallback(state: ProxyState, signal?: AbortSignal): Promise<ManualFallbackOutcome> {
        const config = vscode.workspace.getConfiguration('otakProxy');
        const fallbackEnabled = config.get<boolean>('enableFallback', true);
        const manualProxyUrl = state.manualProxyUrl;

        if (!fallbackEnabled || !manualProxyUrl) {
            return 'notConfigured';
        }

        const verdict = await this.testFallback(manualProxyUrl, signal);
        if (fallbackEngages(state, verdict)) {
            this.engageFallback(state, manualProxyUrl);
            return 'engaged';
        }

        state.autoProxyUrl = undefined;
        state.autoModeOff = true;
        state.usingFallbackProxy = false;
        state.fallbackProxyUrl = undefined;
        state.lastDetectionSource = undefined;
        clearDetectedSplitFields(state);
        setRequiresAuthFromLiveUrls(state);
        Logger.log(`Fallback proxy not usable (${verdict}) - Auto Mode OFF`);
        return 'autoOff';
    }

    /**
     * Retests the manual fallback while Auto is OFF with no system proxy
     * (#152). The monitor calls it on the connection-test cadence for a check
     * that detected no system proxy; nothing else retests this state, so Auto
     * stayed OFF until a toggle, a restart, or a system proxy change.
     *
     * Auto: OFF was entered because this fallback did not answer, so only
     * proof that it answers (`alive`, `fallbackEngages`) leaves it; a result
     * that proves neither (a DNS failure, a timeout before any connection)
     * keeps Auto: OFF and writes nothing (#97). Startup and the monitor's
     * proxy-loss report leave Auto: OFF on the same proof (#158). A toggle,
     * sync, or detection that commits during the test makes the result stale,
     * and it changes nothing.
     *
     * @returns Whether a probe ran and whether a future one is still due.
     */
    async retestManualFallback(): Promise<FallbackRetestOutcome> {
        const state = await this.context.proxyStateManager.getState();
        const fallbackUrl = this.fallbackAwaitingRetest(state);
        const connectionTester = this.getConnectionTester();
        if (!fallbackUrl || !connectionTester) {
            return 'skipped';
        }

        const started = captureLogicalGeneration(state);
        const maskedUrl = this.context.sanitizer.maskPassword(fallbackUrl);
        Logger.log(`Retesting fallback proxy: ${maskedUrl}`);
        const result = await connectionTester.testProxyAuto(fallbackUrl);
        const verdict = proxyEndpointVerdict(result);
        // Retests bypass the monitor's normal test-complete event. Carry the
        // fresh verdict into the recovery write, not the original refusal.
        state.lastTestResult = result;
        state.proxyReachable = verdict === 'alive';
        state.lastTestTimestamp = result.timestamp ?? Date.now();
        if (!fallbackEngages(state, verdict)) {
            // A failed retest changes no settings or persisted state.
            const current = await this.context.proxyStateManager.getState();
            if (!isStaleGeneration(started, current)) {
                this.context.updateStatusBar?.(state);
            }
            Logger.log(`Fallback proxy ${maskedUrl} not proven reachable (${verdict}) - Auto Mode stays OFF`);
            return this.fallbackAwaitingRetest(current) ? 'waiting' : 'settled';
        }

        this.engageFallback(state, fallbackUrl);
        const current = await this.saveAndApplyAutoProxyState(started, state, undefined);
        return this.fallbackAwaitingRetest(current) ? 'waiting' : 'settled';
    }

    /** Under PAC/WPAD a previously removed endpoint may still be recorded.
     * It is not a usable system URL and must not block fallback recovery. */
    private fallbackAwaitingRetest(state: ProxyState): string | undefined {
        if (
            state.mode !== ProxyMode.Auto ||
            state.autoModeOff !== true ||
            (state.autoProxyUrl && !isUnsupportedAutoConfig({
                kind: state.lastDetectionKind, capability: state.lastDetectionCapability
            })) ||
            state.usingFallbackProxy
        ) {
            return undefined;
        }

        const config = vscode.workspace.getConfiguration('otakProxy');
        if (!config.get<boolean>('enableFallback', true)) {
            return undefined;
        }
        return state.manualProxyUrl || undefined;
    }

    private engageFallback(state: ProxyState, manualProxyUrl: string): void {
        state.autoProxyUrl = manualProxyUrl;
        state.autoModeOff = false;
        state.usingFallbackProxy = true;
        state.fallbackProxyUrl = manualProxyUrl;
        state.lastDetectionSource = 'fallback';
        clearDetectedSplitFields(state);
        setRequiresAuthFromLiveUrls(state);
        Logger.log(`Using fallback proxy: ${this.context.sanitizer.maskPassword(manualProxyUrl)}`);
    }

    private async applyFallbackProxyState(state: ProxyState, signal?: AbortSignal): Promise<void> {
        if (await this.resolveManualFallback(state, signal) !== 'notConfigured') {
            return;
        }

        state.autoProxyUrl = undefined;
        state.autoModeOff = true;
        state.usingFallbackProxy = false;
        state.fallbackProxyUrl = undefined;
        state.lastDetectionSource = undefined;
        clearDetectedSplitFields(state);
        setRequiresAuthFromLiveUrls(state);
    }

    /**
     * What one test of the manual fallback proves. Without a connection tester
     * nothing can be tested, and nothing takes over: that counts as `unreachable`.
     */
    private async testFallback(proxyUrl: string, signal?: AbortSignal): Promise<ProxyEndpointVerdict> {
        const connectionTester = this.getConnectionTester();
        if (!connectionTester) {
            return 'unreachable';
        }

        Logger.log(`Testing fallback proxy: ${this.context.sanitizer.maskPassword(proxyUrl)}`);
        const result = signal
            ? await connectionTester.testProxyAuto(proxyUrl, { signal })
            : await connectionTester.testProxyAuto(proxyUrl);
        return proxyEndpointVerdict(result);
    }
}
