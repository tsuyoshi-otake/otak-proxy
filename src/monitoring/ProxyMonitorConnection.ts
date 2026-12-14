import { isUnsupportedAutoConfig } from '../config/SystemProxyDetector';
import { Logger } from '../utils/Logger';
import { LogicalGeneration } from '../core/LogicalGeneration';
import { isProxyEndpointReachable, isProxyEndpointUnreachable, TestResult } from '../utils/ProxyUtils';
import { ReportedProxyChange } from '../utils/ProxyTestTypes';
import { ProxyConnectionTester } from './ProxyConnectionTester';
import { ProxyTestScheduler } from './ProxyTestScheduler';
import { ProxyCheckTrigger, ProxyDetectionResult, ProxyMonitorConfig } from './ProxyMonitorTypes';

/** The `proxyStateChanged` payload: the endpoint's reachability flipped. */
export interface ReachabilityChange {
    proxyUrl: string;
    reachable: boolean;
    previousState: boolean;
    /** Set when the check that flipped it reports proxyChanged after it (#102). */
    proxyChange?: ReportedProxyChange;
}

export interface ProxyMonitorConnectionEvents {
    onTestComplete(result: TestResult): void;
    onReachabilityChanged(data: ReachabilityChange): void;
    onScheduleChanged(): void;
}

export interface ProxyMonitorConnectionState {
    tester?: ProxyConnectionTester;
    scheduler?: ProxyTestScheduler;
    lastProxyReachable: boolean;
    lastConnectionTestAt: number | null;
    waitingForFallback: boolean;
    events: ProxyMonitorConnectionEvents;
    captureGeneration?: () => Promise<LogicalGeneration | undefined>;
    /**
     * What a check that detects no system proxy tests instead of a proxy: the
     * manual fallback that Auto: OFF is waiting for (#152). Resolves true when
     * it ran a connection test; only then does the test interval restart.
     */
    noSystemProxyTest?: () => Promise<boolean>;
}

export function createProxyMonitorConnectionState(
    tester: ProxyConnectionTester | undefined,
    events: ProxyMonitorConnectionEvents,
    initialConfig: ProxyMonitorConfig
): ProxyMonitorConnectionState {
    return {
        tester,
        scheduler: tester ? new ProxyTestScheduler(tester, initialConfig.connectionTestInterval) : undefined,
        lastProxyReachable: false,
        lastConnectionTestAt: null,
        waitingForFallback: false,
        events,
        captureGeneration: undefined,
        noSystemProxyTest: undefined
    };
}

async function stampTestGeneration(
    state: ProxyMonitorConnectionState,
    result: TestResult
): Promise<TestResult> {
    if (result.startedGeneration || !state.captureGeneration) {
        return result;
    }

    try {
        const startedGeneration = await state.captureGeneration();
        return startedGeneration ? { ...result, startedGeneration } : result;
    } catch {
        return result;
    }
}

function shouldUseConnectionScheduler(
    state: ProxyMonitorConnectionState,
    config: ProxyMonitorConfig
): boolean {
    return Boolean(
        state.tester &&
        state.scheduler &&
        config.enableConnectionTest &&
        config.pollingInterval > config.connectionTestInterval
    );
}

export function handleConnectionConfigChange(
    state: ProxyMonitorConnectionState,
    oldConfig: ProxyMonitorConfig,
    newConfig: ProxyMonitorConfig,
    lastProxyUrl: string | null
): void {
    const wasUsingScheduler = shouldUseConnectionScheduler(state, oldConfig);
    const shouldUseSchedulerNow = shouldUseConnectionScheduler(state, newConfig);

    updateConnectionTestInterval(state, oldConfig, newConfig);
    handleConnectionTestEnabledChange(state, oldConfig, newConfig, shouldUseSchedulerNow, lastProxyUrl);
    reconcileSchedulerUsage(state, wasUsingScheduler, shouldUseSchedulerNow, newConfig, lastProxyUrl);
}

export function startConnectionSchedulerIfNeeded(
    state: ProxyMonitorConnectionState,
    config: ProxyMonitorConfig,
    lastProxyUrl: string | null
): void {
    if (shouldUseConnectionScheduler(state, config) && lastProxyUrl && state.scheduler && !state.scheduler.isActive()) {
        startConnectionScheduler(state, lastProxyUrl);
    }
}

export function stopConnectionScheduler(state: ProxyMonitorConnectionState): void {
    if (state.scheduler?.isActive()) {
        state.scheduler.stop();
        Logger.info('Connection test scheduler stopped');
    }
}

export async function handleConnectionDetectionResult(
    state: ProxyMonitorConnectionState,
    result: ProxyDetectionResult,
    trigger: ProxyCheckTrigger,
    config: ProxyMonitorConfig,
    lastProxyUrl: string | null,
    monitorActive: boolean,
    proxyChange?: ReportedProxyChange,
    signal?: AbortSignal
): Promise<void> {
    const useScheduler = shouldUseConnectionScheduler(state, config);
    const proxyChanged = result.success && result.proxyUrl !== lastProxyUrl;

    if (!useScheduler) {
        stopConnectionScheduler(state);
    }

    if (canTestDetectedProxy(state, result, config)) {
        state.waitingForFallback = false;
        alignSchedulerForDetectedProxy(state, result.proxyUrl!, useScheduler, monitorActive);
        await runConnectionTestIfNeeded(state, result, trigger, proxyChanged, useScheduler, config, proxyChange, signal);
        return;
    }

    resetConnectionStateWhenNoProxy(state, result);
    await runNoSystemProxyTestIfDue(state, result, trigger, proxyChanged || proxyChange !== undefined, config, signal);
}

export function isConnectionProxyReachable(state: ProxyMonitorConnectionState): boolean {
    return state.lastProxyReachable;
}

export async function triggerManualConnectionTest(
    state: ProxyMonitorConnectionState,
    lastProxyUrl: string | null
): Promise<TestResult | undefined> {
    if (!state.tester || !lastProxyUrl) {
        return undefined;
    }

    return state.tester.testProxyManual(lastProxyUrl);
}

function updateConnectionTestInterval(
    state: ProxyMonitorConnectionState,
    oldConfig: ProxyMonitorConfig,
    newConfig: ProxyMonitorConfig
): void {
    if (oldConfig.connectionTestInterval === newConfig.connectionTestInterval || !state.scheduler) {
        return;
    }

    state.scheduler.updateInterval(newConfig.connectionTestInterval);
    Logger.info(`Connection test interval updated to ${newConfig.connectionTestInterval}ms`);
}

function handleConnectionTestEnabledChange(
    state: ProxyMonitorConnectionState,
    oldConfig: ProxyMonitorConfig,
    newConfig: ProxyMonitorConfig,
    shouldUseSchedulerNow: boolean,
    lastProxyUrl: string | null
): void {
    if (oldConfig.enableConnectionTest === newConfig.enableConnectionTest) {
        return;
    }

    if (!newConfig.enableConnectionTest) {
        stopConnectionScheduler(state);
        Logger.info('Connection testing disabled');
        return;
    }

    startConnectionSchedulerForMode(state, shouldUseSchedulerNow, lastProxyUrl);
    Logger.info('Connection testing re-enabled');
}

function reconcileSchedulerUsage(
    state: ProxyMonitorConnectionState,
    wasUsingScheduler: boolean,
    shouldUseSchedulerNow: boolean,
    config: ProxyMonitorConfig,
    lastProxyUrl: string | null
): void {
    if (wasUsingScheduler !== shouldUseSchedulerNow) {
        updateSchedulerMode(state, shouldUseSchedulerNow, lastProxyUrl);
        return;
    }

    if (isSchedulerActiveForCurrentProxy(state, shouldUseSchedulerNow, config, lastProxyUrl)) {
        state.scheduler!.updateProxyUrl(lastProxyUrl!);
    }
}

function updateSchedulerMode(
    state: ProxyMonitorConnectionState,
    shouldUseSchedulerNow: boolean,
    lastProxyUrl: string | null
): void {
    if (!shouldUseSchedulerNow) {
        stopConnectionScheduler(state);
        return;
    }

    startConnectionSchedulerForMode(state, shouldUseSchedulerNow, lastProxyUrl);
}

function startConnectionSchedulerForMode(
    state: ProxyMonitorConnectionState,
    shouldUseSchedulerNow: boolean,
    lastProxyUrl: string | null
): void {
    if (shouldUseSchedulerNow && lastProxyUrl && state.scheduler && !state.scheduler.isActive()) {
        startConnectionScheduler(state, lastProxyUrl);
    }
}

function isSchedulerActiveForCurrentProxy(
    state: ProxyMonitorConnectionState,
    shouldUseSchedulerNow: boolean,
    config: ProxyMonitorConfig,
    lastProxyUrl: string | null
): boolean {
    return Boolean(
        shouldUseSchedulerNow &&
        config.enableConnectionTest &&
        lastProxyUrl &&
        state.scheduler?.isActive()
    );
}

function startConnectionScheduler(state: ProxyMonitorConnectionState, proxyUrl: string): void {
    if (!state.scheduler) {
        return;
    }

    state.scheduler.start(proxyUrl, (testResult: TestResult) => {
        recordScheduledTestResult(state, proxyUrl, testResult);
    });

    Logger.info(`Connection test scheduler started for ${proxyUrl}`);
}

function recordScheduledTestResult(
    state: ProxyMonitorConnectionState,
    proxyUrl: string,
    testResult: TestResult
): void {
    state.lastConnectionTestAt = testStartedAt(testResult);
    state.events.onTestComplete(testResult);
    state.events.onScheduleChanged();

    const effectiveProxyUrl = testResult.proxyUrl ?? proxyUrl;
    updateReachabilityState(state, effectiveProxyUrl, isProxyEndpointReachable(testResult));
}

function canTestDetectedProxy(
    state: ProxyMonitorConnectionState,
    result: ProxyDetectionResult,
    config: ProxyMonitorConfig
): boolean {
    return Boolean(
        result.success &&
        result.proxyUrl &&
        state.tester &&
        config.enableConnectionTest
    );
}

function alignSchedulerForDetectedProxy(
    state: ProxyMonitorConnectionState,
    proxyUrl: string,
    useScheduler: boolean,
    monitorActive: boolean
): void {
    if (!useScheduler || !state.scheduler) {
        return;
    }

    if (state.scheduler.isActive()) {
        state.scheduler.updateProxyUrl(proxyUrl);
    } else if (monitorActive) {
        startConnectionScheduler(state, proxyUrl);
    }
}

async function runConnectionTestIfNeeded(
    state: ProxyMonitorConnectionState,
    result: ProxyDetectionResult,
    trigger: ProxyCheckTrigger,
    proxyChanged: boolean,
    useScheduler: boolean,
    config: ProxyMonitorConfig,
    proxyChange: ReportedProxyChange | undefined,
    signal?: AbortSignal
): Promise<void> {
    if (!shouldRunConnectionTest(state, trigger, proxyChanged, useScheduler, config)) {
        return;
    }

    if (isConnectionTesterBusy(state) && !proxyChanged) {
        return;
    }

    const testResult = await stampTestGeneration(state, await state.tester!.testProxyAuto(result.proxyUrl!));
    if (!signal?.aborted) {
        recordConnectionTestResult(state, result, proxyChange ? { ...testResult, proxyChange } : testResult);
    }
}

function shouldRunConnectionTest(
    state: ProxyMonitorConnectionState,
    trigger: ProxyCheckTrigger,
    proxyChanged: boolean,
    useScheduler: boolean,
    config: ProxyMonitorConfig
): boolean {
    const isPollingTrigger = trigger === 'polling';
    const isTestDueForPolling = isConnectionTestDue(state, config);

    return proxyChanged || (!useScheduler && (!isPollingTrigger || isTestDueForPolling));
}

function isConnectionTestDue(state: ProxyMonitorConnectionState, config: ProxyMonitorConfig): boolean {
    return state.lastConnectionTestAt === null ||
        (Date.now() - state.lastConnectionTestAt) >= config.connectionTestInterval;
}

/**
 * When the test began. The due check compares against this, not the end time:
 * a test that takes a few seconds would otherwise make a 60 s interval fall
 * just short on the second 30 s poll and run every ~90 s.
 */
function testStartedAt(testResult: TestResult): number {
    const finishedAt = testResult.timestamp ?? Date.now();
    return finishedAt - (testResult.duration ?? 0);
}

function isConnectionTesterBusy(state: ProxyMonitorConnectionState): boolean {
    return typeof state.tester?.isTestInProgress === 'function'
        ? state.tester.isTestInProgress()
        : false;
}

function recordConnectionTestResult(
    state: ProxyMonitorConnectionState,
    result: ProxyDetectionResult,
    testResult: TestResult
): void {
    state.lastConnectionTestAt = testStartedAt(testResult);
    result.testResult = testResult;
    result.proxyReachable = isProxyEndpointReachable(testResult);
    state.events.onTestComplete(testResult);

    if (isProxyEndpointUnreachable(testResult)) {
        Logger.warn(`Proxy ${result.proxyUrl} detected but endpoint is unreachable`);
    } else if (!testResult.success) {
        Logger.warn(`Proxy ${result.proxyUrl} canary failed (${testResult.failureKind ?? 'unknown'})`);
    }

    updateReachabilityState(state, result.proxyUrl!, isProxyEndpointReachable(testResult), testResult.proxyChange);
}

function updateReachabilityState(
    state: ProxyMonitorConnectionState,
    proxyUrl: string,
    reachable: boolean,
    proxyChange?: ReportedProxyChange
): void {
    const wasReachable = state.lastProxyReachable;
    state.lastProxyReachable = reachable;

    if (wasReachable !== reachable) {
        state.events.onReachabilityChanged({
            proxyUrl,
            reachable,
            previousState: wasReachable,
            ...(proxyChange ? { proxyChange } : {})
        });
    }
}

function resetConnectionStateWhenNoProxy(
    state: ProxyMonitorConnectionState,
    result: ProxyDetectionResult
): void {
    if (result.success && !result.proxyUrl) {
        stopConnectionScheduler(state);
        state.lastProxyReachable = false;
        if (isUnsupportedAutoConfig(result)) {
            state.waitingForFallback = false;
        }
    }
}

/**
 * Runs {@link ProxyMonitorConnectionState.noSystemProxyTest} for a check that
 * detected no system proxy — neither a URL nor a PAC/WPAD (#152). It keeps the
 * cadence of the proxy connection test: a polling check runs it once the test
 * interval has passed since the last test started, any other check (focus,
 * configuration) at once, and never while a connection test is running. A
 * check that reports a change runs nothing: its proxyChanged handler resolves
 * the fallback itself.
 */
async function runNoSystemProxyTestIfDue(
    state: ProxyMonitorConnectionState,
    result: ProxyDetectionResult,
    trigger: ProxyCheckTrigger,
    reportsChange: boolean,
    config: ProxyMonitorConfig,
    signal?: AbortSignal
): Promise<void> {
    const test = state.noSystemProxyTest;
    if (
        !test ||
        !config.enableConnectionTest ||
        !result.success ||
        result.proxyUrl ||
        isUnsupportedAutoConfig(result) ||
        reportsChange ||
        (trigger === 'polling' && !isConnectionTestDue(state, config)) ||
        isConnectionTesterBusy(state)
    ) {
        return;
    }

    const startedAt = Date.now();
    let tested = true;
    try {
        tested = await test();
    } catch (error) {
        if (signal?.aborted) {
            return;
        }
        // Counted like a test that ran: a failure that repeats waits for the
        // test interval instead of running again at every poll.
        const message = error instanceof Error ? error.message : String(error);
        Logger.warn(`Connection test without a system proxy failed: ${message}`);
    }
    if (signal?.aborted) {
        return;
    }
    state.waitingForFallback = tested;
    if (tested) {
        state.lastConnectionTestAt = startedAt;
    }
}
