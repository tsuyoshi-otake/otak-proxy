import * as vscode from 'vscode';
import { ProxyConnectionTester } from '../monitoring/ProxyConnectionTester';
import { Logger } from '../utils/Logger';
import { assignDetectedProxyToState, clearDetectedSplitFields, splitApplyOptionsFromState, splitRoutingIdentity } from '../config/DetectedProxyValue';
import { isUnsupportedAutoConfig, type ProxyDetectionWithSource } from '../config/SystemProxyDetector';
import { unsupportedAutoConfigKindLabel } from '../diagnostics/unsupportedAutoConfig';
import { detectSystemProxySettingsWithSource, proxyEndpointVerdict, type ProxyEndpointVerdict } from '../utils/ProxyUtils';
import { clearPendingThenPublish, newConvergencePendingToken } from './ApplyConvergence';
import { InitializerContext } from './ExtensionInitializerTypes';
import { commitUnlessStale, publishUnlessStale } from './GenerationFence';
import { LogicalGeneration, captureLogicalGeneration, isStaleGeneration } from './LogicalGeneration';
import { applyProxyThroughContext } from './ProxyApplyInvoker';
import { AppliedProxySource, ProxyMode, ProxyState, SystemProxyCheckOutcome } from './types';
import { setRequiresAuthFromLiveUrls } from '../utils/ProxyStateSanitizer';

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
    constructor(
        private readonly context: InitializerContext,
        private readonly getConnectionTester: () => ProxyConnectionTester | null
    ) {}

    /**
     * Check and update system proxy.
     */
    async checkAndUpdateSystemProxy(): Promise<SystemProxyCheckOutcome> {
        const stateBeforeDetection = await this.context.proxyStateManager.getState();

        const now = Date.now();
        if (this.shouldSkipRecentNonAutoCheck(stateBeforeDetection, now)) {
            return 'completed';
        }

        const started = captureLogicalGeneration(stateBeforeDetection);
        const detected = await detectSystemProxySettingsWithSource();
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
        if (isStaleGeneration(started, state)) {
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
            await this.updateAutoProxyState(started, state, detected, detectedSource);
            return 'completed';
        }

        await this.saveDetectedProxyForNonAutoMode(started, state, detected, detectedSource);
        return 'completed';
    }

    private shouldSkipRecentNonAutoCheck(state: ProxyState, now: number): boolean {
        return Boolean(
            state.mode !== ProxyMode.Auto &&
            state.lastSystemProxyCheck &&
            (now - state.lastSystemProxyCheck) < 300000 &&
            state.autoProxyUrl
        );
    }

    private async updateAutoProxyState(
        started: LogicalGeneration,
        state: ProxyState,
        detected: ProxyDetectionWithSource,
        detectedSource: AppliedProxySource | undefined
    ): Promise<void> {
        const previousProxy = state.autoProxyUrl;
        const previousSplitRouting = splitRoutingIdentity(state);
        const wasAutoModeOff = state.autoModeOff === true;
        const previousKind = state.lastDetectionKind;
        const detectedProxy = detected.proxyUrl;

        if (detectedProxy) {
            this.applyDetectedProxyState(state, detected, detectedSource);
        } else if (isUnsupportedAutoConfig(detected)) {
            await this.applyUnsupportedAutoConfigState(state, detected);
            if (!state.usingFallbackProxy) {
                await this.saveAndPublishState(started, state);
                this.notifyUnsupportedAutoConfig(state, previousKind);
                this.context.updateStatusBar?.(await this.context.proxyStateManager.getState());
                return;
            }
        } else {
            this.clearAutoConfigMetadata(state);
            await this.applyFallbackProxyState(state);
        }

        if (
            previousProxy === state.autoProxyUrl &&
            previousSplitRouting === splitRoutingIdentity(state) &&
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
        detected: ProxyDetectionWithSource
    ): Promise<void> {
        state.systemProxyDetected = true;
        state.lastDetectionKind = detected.kind;
        state.lastDetectionCapability = detected.capability;
        state.lastDetectionSource = detected.source ?? undefined;
        clearDetectedSplitFields(state);

        const config = vscode.workspace.getConfiguration('otakProxy');
        const fallbackEnabled = config.get<boolean>('enableFallback', true);

        if (fallbackEnabled && state.manualProxyUrl && fallbackEngages(state, await this.testFallback(state.manualProxyUrl))) {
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
    ): Promise<void> {
        const pendingToken = newConvergencePendingToken();
        const pending = await commitUnlessStale(this.context.proxyStateManager, started, 'detection', current => ({
            ...current,
            ...state,
            revision: current.revision,
            convergencePending: true,
            convergencePendingToken: pendingToken
        }));
        if (pending === 'stale') {
            return;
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
        if (applied) {
            this.notifyAutoProxyChange(state, previousProxy);
        }
        this.context.updateStatusBar?.(published);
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

        if (state.usingFallbackProxy) {
            // A PAC/WPAD/GNOME auto-config this extension cannot resolve is named,
            // so the notice says what the manual fallback stands in for.
            if (state.lastDetectionCapability === 'unsupported') {
                this.context.userNotifier.showSuccess(
                    'fallback.ignoringAutoConfig',
                    {
                        kind: unsupportedAutoConfigKindLabel(state.lastDetectionKind),
                        url: this.context.sanitizer.maskPassword(state.autoProxyUrl!)
                    }
                );
                return;
            }
            this.context.userNotifier.showSuccess(
                'fallback.usingManualProxy',
                { url: this.context.sanitizer.maskPassword(state.autoProxyUrl!) }
            );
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
    ): Promise<void> {
        if (isUnsupportedAutoConfig(detected)) {
            state.lastDetectionSource = detected.source ?? undefined;
            state.lastDetectionKind = detected.kind;
            state.lastDetectionCapability = detected.capability;
            clearDetectedSplitFields(state);
            setRequiresAuthFromLiveUrls(state);
            await this.saveAndPublishState(started, state);
            return;
        }

        if (detected.proxyUrl) {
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
        await this.saveAndPublishState(started, state);
    }

    private async saveAndPublishState(started: LogicalGeneration, state: ProxyState): Promise<void> {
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
            return;
        }

        const current = await this.context.proxyStateManager.getState();
        await publishUnlessStale(
            this.context.publishProxyState,
            captureLogicalGeneration(current),
            'detection',
            current
        );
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
    async resolveManualFallback(state: ProxyState): Promise<ManualFallbackOutcome> {
        const config = vscode.workspace.getConfiguration('otakProxy');
        const fallbackEnabled = config.get<boolean>('enableFallback', true);
        const manualProxyUrl = state.manualProxyUrl;

        if (!fallbackEnabled || !manualProxyUrl) {
            return 'notConfigured';
        }

        const verdict = await this.testFallback(manualProxyUrl);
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
     * @returns Whether a connection test ran.
     */
    async retestManualFallback(): Promise<boolean> {
        const state = await this.context.proxyStateManager.getState();
        const fallbackUrl = this.fallbackAwaitingRetest(state);
        const connectionTester = this.getConnectionTester();
        if (!fallbackUrl || !connectionTester) {
            return false;
        }

        const started = captureLogicalGeneration(state);
        const maskedUrl = this.context.sanitizer.maskPassword(fallbackUrl);
        Logger.log(`Retesting fallback proxy: ${maskedUrl}`);
        const verdict = proxyEndpointVerdict(await connectionTester.testProxyAuto(fallbackUrl));
        if (!fallbackEngages(state, verdict)) {
            Logger.log(`Fallback proxy ${maskedUrl} not proven reachable (${verdict}) - Auto Mode stays OFF`);
            return true;
        }

        this.engageFallback(state, fallbackUrl);
        await this.saveAndApplyAutoProxyState(started, state, undefined);
        return true;
    }

    /** The fallback a retest is for: Auto is OFF, holds no proxy, and a fallback is configured. */
    private fallbackAwaitingRetest(state: ProxyState): string | undefined {
        if (
            state.mode !== ProxyMode.Auto ||
            state.autoModeOff !== true ||
            state.autoProxyUrl ||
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

    private async applyFallbackProxyState(state: ProxyState): Promise<void> {
        if (await this.resolveManualFallback(state) !== 'notConfigured') {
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
    private async testFallback(proxyUrl: string): Promise<ProxyEndpointVerdict> {
        const connectionTester = this.getConnectionTester();
        if (!connectionTester) {
            return 'unreachable';
        }

        Logger.log(`Testing fallback proxy: ${this.context.sanitizer.maskPassword(proxyUrl)}`);
        return proxyEndpointVerdict(await connectionTester.testProxyAuto(proxyUrl));
    }
}
