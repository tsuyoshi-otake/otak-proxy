/**
 * @file ExtensionInitializer
 * @description Handles extension initialization logic
 *
 * Requirements:
 * - 1.1: Modular initialization
 * - 1.2: Simplified extension.ts
 * Feature: auto-mode-proxy-testing
 * - 4.1: Startup connection test execution
 * - 4.2: Enable proxy on successful test
 * - 4.3: Disable proxy on failed test
 * - 4.4: Handle indeterminate state until test completes
 */

import * as vscode from 'vscode';
import { commitDecidedPatch } from './ApplyConvergence';
import { captureLogicalGeneration } from './LogicalGeneration';
import { FallbackCheck, ProxyMode, ProxyState, SystemProxyCheckOutcome } from './types';
import { ProxyMonitor, ProxyDetectionResult } from '../monitoring/ProxyMonitor';
import type { ReachabilityChange } from '../monitoring/ProxyMonitorConnection';
import { ProxyConnectionTester } from '../monitoring/ProxyConnectionTester';
import { settingSecondsToMs } from '../monitoring/ProxyMonitorConfig';
import { Logger } from '../utils/Logger';
import { TestResult } from '../utils/ProxyUtils';
import { InitializerContext } from './ExtensionInitializerTypes';
import { InitialSetupFlow } from './InitialSetupFlow';
import { SystemProxyUpdateService } from './SystemProxyUpdateService';
import {
    handleProxyChanged,
    handleProxyStateChanged,
    handleProxyTestComplete,
    StartupTestState
} from './ExtensionProxyEventHandlers';

export type { InitializerContext } from './ExtensionInitializerTypes';

/**
 * ExtensionInitializer handles initialization logic
 * Feature: auto-mode-proxy-testing
 */
export class ExtensionInitializer {
    private context: InitializerContext;
    private proxyMonitor: ProxyMonitor | null = null;
    private connectionTester: ProxyConnectionTester | null = null;
    private initialSetupFlow: InitialSetupFlow;
    private systemProxyUpdateService: SystemProxyUpdateService;
    private systemProxyCheckInterval: NodeJS.Timeout | undefined;
    private startupTestState: StartupTestState = { isPending: false };
    private proxyMonitorEventQueue: Promise<void> = Promise.resolve();
    /**
     * Counts stop requests. A monitoring start that awaits detection compares
     * it afterwards, so a stop that arrived in between is not undone (#130).
     */
    private monitoringStopRequests = 0;

    constructor(context: InitializerContext) {
        this.context = context;
        // Initialize connection tester for startup and Auto mode testing
        this.connectionTester = new ProxyConnectionTester(this.context.userNotifier);
        this.initialSetupFlow = new InitialSetupFlow(
            this.context,
            () => this.startSystemProxyMonitoring()
        );
        this.systemProxyUpdateService = new SystemProxyUpdateService(
            this.context,
            () => this.connectionTester
        );
    }

    /**
     * Set the status bar update callback
     * Called after StatusBarManager is initialized
     */
    setStatusBarUpdater(updater: (state: ProxyState) => void): void {
        this.context.updateStatusBar = updater;
    }

    /**
     * Initialize ProxyMonitor with configuration from settings
     * Feature: auto-mode-proxy-testing - Integrates connection testing
     */
    initializeProxyMonitor(): ProxyMonitor {
        const config = vscode.workspace.getConfiguration('otakProxy');
        // Raw values: normalizeProxyMonitorConfig owns their validity.
        const pollingInterval = config.get<unknown>('pollingInterval', 30);
        const maxRetries = config.get<unknown>('maxRetries', 3);
        const priority = config.get<string[]>('detectionSourcePriority', ['environment', 'vscode', 'platform']);
        const enableConnectionTest = config.get<boolean>('autoTestEnabled', true);
        const connectionTestInterval = settingSecondsToMs(config.get<unknown>('testInterval', 60));

        // Update SystemProxyDetector priority
        this.context.systemProxyDetector.updateDetectionPriority(priority);

        // Create ProxyMonitor with configuration and connection tester
        this.proxyMonitor = new ProxyMonitor(
            this.context.systemProxyDetector,
            this.context.proxyChangeLogger,
            {
                pollingInterval: settingSecondsToMs(pollingInterval),
                debounceDelay: 1000, // 1 second debounce
                maxRetries: maxRetries as number, // raw setting value; the monitor normalizes it
                retryBackoffBase: 1, // 1 second base
                detectionSourcePriority: priority,
                enableConnectionTest: enableConnectionTest,
                connectionTestInterval: connectionTestInterval
            },
            this.connectionTester || undefined
        );

        // Set up proxyChanged event handler. A change the handler did not adopt
        // is handed back to the monitor, which reports the detection again at
        // its next check (#136).
        const monitor = this.proxyMonitor;
        monitor.on('proxyChanged', (result: ProxyDetectionResult) => {
            this.enqueueProxyMonitorEvent(async () => {
                let outcome: Awaited<ReturnType<typeof handleProxyChanged>>;
                try {
                    outcome = await handleProxyChanged(
                        this.context,
                        result,
                        state => this.systemProxyUpdateService.resolveManualFallback(state)
                    );
                } catch (error) {
                    if (error instanceof Error && error.name === 'AbortError') {
                        // stop() already cleared this lifecycle's pending report.
                        return;
                    }
                    // A report whose handler threw still gets an answer: count
                    // it not-adopted so the bounded re-report path decides on a
                    // fresh detection whether the state adopted it — an
                    // unanswered report would block the streak reset forever
                    // (#136). The error keeps its existing logged path.
                    monitor.proxyChangeNotAdopted(result);
                    throw error;
                }
                if (outcome === 'notAdopted') {
                    monitor.proxyChangeNotAdopted(result);
                } else {
                    // A settled report releases the monitor's outstanding
                    // report so the next quiet check ends the rejection
                    // streak — while it is outstanding the streak is kept
                    // (#136).
                    monitor.proxyChangeSettled(result);
                }
            });
        });

        // Feature: auto-mode-proxy-testing - Handle test complete events
        this.proxyMonitor.on('proxyTestComplete', (testResult: TestResult) => {
            this.enqueueProxyMonitorEvent(() => handleProxyTestComplete(this.context, this.startupTestState, testResult));
        });

        // Feature: auto-mode-proxy-testing - Handle state changes based on reachability
        this.proxyMonitor.on('proxyStateChanged', (data: ReachabilityChange) => {
            this.enqueueProxyMonitorEvent(() => handleProxyStateChanged(this.context, data));
        });

        // Set up allRetriesFailed event handler
        this.proxyMonitor.on('allRetriesFailed', (data: { error: string; trigger: string }) => {
            Logger.error(`All proxy detection retries failed: ${data.error}`);
            this.context.userNotifier.showWarning(
                'warning.detectionFailedRetries'
            );
        });

        this.proxyMonitor.setGenerationCapture(async () => {
            return captureLogicalGeneration(await this.context.proxyStateManager.getState());
        });

        // Without a system proxy, only the manual fallback can end Auto: OFF,
        // so the monitor retests it on the connection-test cadence (#152).
        this.proxyMonitor.setNoSystemProxyTest(() => this.systemProxyUpdateService.retestManualFallback());

        return this.proxyMonitor;
    }

    private enqueueProxyMonitorEvent(task: () => Promise<void>): void {
        // EventEmitter does not await async listeners. Serialize adjacent monitor
        // events in emission order so each read-modify-write observes the previous
        // event's committed metadata instead of overwriting it with a stale state.
        this.proxyMonitorEventQueue = this.proxyMonitorEventQueue
            .then(task, task)
            .catch(error => {
                Logger.error('Proxy monitor event handler failed:', error);
            });
    }

    /**
     * Get the initialized ProxyMonitor instance
     */
    getProxyMonitor(): ProxyMonitor | null {
        return this.proxyMonitor;
    }

    /**
     * Start system proxy monitoring
     * Feature: auto-mode-proxy-testing - Runs startup connection test
     */
    async startSystemProxyMonitoring(fallback?: FallbackCheck, signal?: AbortSignal): Promise<void> {
        const stopRequests = this.monitoringStopRequests;
        const state = await this.context.proxyStateManager.getState();

        // Monitoring is only meaningful in Auto mode. In other modes, ensure it's stopped.
        if (state.mode !== ProxyMode.Auto) {
            await this.stopSystemProxyMonitoring();
            return;
        }

        // If already running, don't reset startup flags or redo expensive work.
        if (this.proxyMonitor?.getState().isActive || signal?.aborted || stopRequests !== this.monitoringStopRequests) {
            return;
        }

        // A toggle already confirmed this exact fallback and applied (or
        // cleared) it. Keep the evidence and schedule the next regular check.
        // A concurrent edit or a different target requires fresh detection.
        if (fallback && this.proxyMonitor && state.manualProxyUrl === fallback.url &&
            state.lastTestTimestamp === fallback.completedAt &&
            ((state.usingFallbackProxy && state.autoProxyUrl === fallback.url) ||
                (state.autoModeOff && !state.autoProxyUrl))) {
            this.startupTestState.isPending = false;
            this.proxyMonitor.start({
                fallbackTestedAt: fallback.startedAt,
                fallbackActive: state.usingFallbackProxy === true,
                kind: state.lastDetectionKind,
                capability: state.lastDetectionCapability
            });
            return;
        }

        // Feature: auto-mode-proxy-testing - Mark state as testing pending
        this.startupTestState.isPending = true;
        // Indeterminate until the test completes. The reset is folded onto
        // the latest state: a missing revision (fresh install, migrated
        // state) counts as 0, and a revision-only commit between the reads is
        // refolded instead of aborting the start (#108).
        const manager = this.context.proxyStateManager;
        const outcome = await commitDecidedPatch(
            manager,
            { proxyReachable: undefined },
            latest => latest.mode === ProxyMode.Auto
        );
        if (outcome.kind === 'moved') {
            this.startupTestState.isPending = false;
            return;
        }
        if (outcome.kind === 'exhausted') {
            Logger.warn('Could not reset proxyReachable before monitoring start (CAS exhausted); starting anyway');
        }
        // Check system proxy immediately using legacy method
        try {
            await this.checkAndUpdateSystemProxy(signal);
        } catch (error) {
            this.startupTestState.isPending = false;
            if (signal?.aborted && error instanceof Error && error.name === 'AbortError') {
                return;
            }
            throw error;
        }

        // The detection above can take seconds. A stop requested meanwhile
        // found the monitor not yet active and had nothing to stop, so this
        // start must not go on to start it; the mode is read again for a
        // switch to Off whose stop is still to come (#130).
        const latest = await this.context.proxyStateManager.getState();
        if (signal?.aborted || stopRequests !== this.monitoringStopRequests || latest.mode !== ProxyMode.Auto) {
            this.startupTestState.isPending = false;
            Logger.info('Monitoring start abandoned: monitoring was stopped or the mode left Auto during detection');
            return;
        }

        // Stop any existing legacy interval
        if (this.systemProxyCheckInterval) {
            clearInterval(this.systemProxyCheckInterval);
            this.systemProxyCheckInterval = undefined;
        }

        // Start ProxyMonitor for polling-based checks
        if (this.proxyMonitor && !this.proxyMonitor.getState().isActive) {
            this.proxyMonitor.start();
            Logger.info('ProxyMonitor started for Auto mode');

            // Feature: auto-mode-proxy-testing - Trigger immediate connection test at startup
            if (latest.mode === ProxyMode.Auto && latest.autoProxyUrl) {
                Logger.info('Triggering startup connection test');
                this.proxyMonitor.triggerCheck('config');
            }
        }
    }

    /**
     * Run a manual connection test
     * Feature: auto-mode-proxy-testing
     */
    async runManualConnectionTest(): Promise<TestResult | undefined> {
        if (this.proxyMonitor) {
            return this.proxyMonitor.triggerConnectionTest();
        }
        return undefined;
    }

    /**
     * Check if startup test is still pending
     * Feature: auto-mode-proxy-testing
     */
    isStartupTestStillPending(): boolean {
        return this.startupTestState.isPending;
    }

    /**
     * Get the connection tester instance
     * Feature: auto-mode-proxy-testing
     */
    getConnectionTester(): ProxyConnectionTester | null {
        return this.connectionTester;
    }

    /**
     * Stop system proxy monitoring
     */
    async stopSystemProxyMonitoring(): Promise<void> {
        this.monitoringStopRequests++;
        this.startupTestState.isPending = false;
        // Stop legacy interval if running
        if (this.systemProxyCheckInterval) {
            clearInterval(this.systemProxyCheckInterval);
            this.systemProxyCheckInterval = undefined;
        }

        // Stop ProxyMonitor
        if (this.proxyMonitor && this.proxyMonitor.getState().isActive) {
            this.proxyMonitor.stop();
            Logger.info('ProxyMonitor stopped');
        }

        // Events already emitted before stop still own state finalization. Wait for
        // the serialized queue so shutdown cannot return while a stale write remains.
        await this.proxyMonitorEventQueue;
    }

    /**
     * Check and update system proxy
     */
    async checkAndUpdateSystemProxy(signal?: AbortSignal): Promise<SystemProxyCheckOutcome> {
        return this.systemProxyUpdateService.checkAndUpdateSystemProxy(signal);
    }

    /**
     * Ask for initial setup
     */
    async askForInitialSetup(): Promise<boolean> {
        return await this.initialSetupFlow.askForInitialSetup();
    }

    /**
     * Handle configuration changes for proxy testing settings
     * Feature: auto-mode-proxy-testing (Task 7.2)
     *
     * @param key - The configuration key that changed
     * @param value - The new value
     *
     * Requirements:
     * - 8.2: Apply new test interval immediately
     * - 8.4: Apply autoTestEnabled changes immediately
     */
    handleConfigurationChange(key: string, value: number | boolean | string): void {
        if (!this.proxyMonitor) {
            return;
        }

        switch (key) {
            case 'testInterval': {
                // The monitor's normalization owns the range and the fallback.
                this.proxyMonitor.updateConfig({
                    connectionTestInterval: settingSecondsToMs(value)
                });

                Logger.info(`Test interval setting changed to ${String(value)}`);
                break;
            }

            case 'autoTestEnabled': {
                const enabled = typeof value === 'boolean' ? value : true;

                // Update ProxyMonitor's connection test enabled state
                this.proxyMonitor.updateConfig({
                    enableConnectionTest: enabled
                });

                if (enabled) {
                    Logger.info('Auto connection testing enabled');
                } else {
                    Logger.info('Auto connection testing disabled');
                }
                break;
            }

            default:
                // Ignore other configuration changes
                break;
        }
    }
}
