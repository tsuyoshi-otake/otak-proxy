/**
 * @file ProxyConnectionTester
 * @description Manages proxy connection testing with support for auto and manual modes
 * Feature: auto-mode-proxy-testing
 *
 * This class handles proxy connection testing with different configurations
 * for automatic (background) testing and manual (user-initiated) testing.
 */

import { UserNotifier } from '../errors/UserNotifier';
import { Logger } from '../utils/Logger';
import { I18nManager } from '../i18n/I18nManager';
import {
    TestResult,
    testProxyConnectionParallel,
    getDefaultTestUrls,
    getDefaultManualTimeout,
    sanitizeProxyUrl
} from '../utils/ProxyUtils';
import { AutoConnectionTestOptions, testProxyConnectionAuto } from '../utils/AutoProxyConnectionTest';
import type { ProxyActivity } from '../core/types';

interface MonitoringContext {
    signal: AbortSignal;
    onActivity: (activity: ProxyActivity | undefined) => void;
}

/**
 * ProxyConnectionTester manages proxy connection testing
 *
 * Features:
 * - Auto mode: 3 second timeout, parallel execution, brief notifications; an
 *   unreachable verdict is confirmed by backoff retests before it is
 *   returned (#150)
 * - Manual mode: 5 second timeout, detailed results
 * - Result caching for each proxy URL
 * - Test-in-progress tracking
 */
export class ProxyConnectionTester {
    private userNotifier: UserNotifier;
    private lastTestResult: Map<string, TestResult>;
    private testsInProgress = 0;
    private monitoring?: MonitoringContext;
    private retryOwner?: symbol;

    constructor(userNotifier: UserNotifier) {
        this.userNotifier = userNotifier;
        this.lastTestResult = new Map();
    }

    /** The monitor, scheduler and fallback resolver share this window's tester. */
    setMonitoringContext(context: MonitoringContext | undefined): void {
        this.monitoring = context;
        this.retryOwner = undefined;
    }

    /**
     * Execute automatic proxy test (3 second timeout, parallel execution)
     * Used for background/periodic testing. A result that proves the proxy
     * unreachable is retested after a backoff and returned only when every
     * attempt agrees (#150), so the test stays in progress for up to ~32 s.
     *
     * @param proxyUrl - The proxy URL to test
     * @returns Test result
     */
    async testProxyAuto(proxyUrl: string, options: AutoConnectionTestOptions = {}): Promise<TestResult> {
        this.testsInProgress++;
        const monitoring = this.monitoring;
        const owner = Symbol();
        const signal = options.signal ?? monitoring?.signal;

        try {
            const result = await testProxyConnectionAuto(proxyUrl, {
                ...options,
                signal,
                onRetry: (attempt, total, delayMs) => {
                    options.onRetry?.(attempt, total, delayMs);
                    if (monitoring && monitoring === this.monitoring && !signal?.aborted) {
                        this.retryOwner = owner;
                        monitoring.onActivity({ kind: 'retrying', attempt, total, retryAt: Date.now() + delayMs });
                    }
                }
            });
            signal?.throwIfAborted();

            // Cache the result
            this.lastTestResult.set(proxyUrl, result);

            // Notify with brief message for auto tests
            this.notifyTestResult(proxyUrl, result, true);

            return result;
        } finally {
            this.testsInProgress--;
            if (monitoring && this.retryOwner === owner) {
                this.retryOwner = undefined;
                monitoring.onActivity(undefined);
            }
        }
    }

    /**
     * Execute manual proxy test (5 second timeout, detailed results)
     * Used for user-initiated testing
     *
     * @param proxyUrl - The proxy URL to test
     * @returns Test result
     */
    async testProxyManual(proxyUrl: string): Promise<TestResult> {
        this.testsInProgress++;

        try {
            const result = await testProxyConnectionParallel(
                proxyUrl,
                getDefaultTestUrls(),
                getDefaultManualTimeout()
            );

            // Cache the result
            this.lastTestResult.set(proxyUrl, result);

            // Notify with detailed message for manual tests
            this.notifyTestResult(proxyUrl, result, false);

            return result;
        } finally {
            this.testsInProgress--;
        }
    }

    /**
     * Get the last test result for a specific proxy URL
     *
     * @param proxyUrl - The proxy URL to look up
     * @returns The last test result, or undefined if not tested
     */
    getLastTestResult(proxyUrl: string): TestResult | undefined {
        return this.lastTestResult.get(proxyUrl);
    }

    /**
     * Check if a test is currently in progress
     *
     * @returns true if a test is running
     */
    isTestInProgress(): boolean {
        return this.testsInProgress > 0;
    }

    /**
     * Clear cached test results
     */
    clearCache(): void {
        this.lastTestResult.clear();
    }

    /**
     * Notify user of test result
     *
     * @param proxyUrl - The tested proxy URL
     * @param result - The test result
     * @param isAuto - Whether this is an automatic test
     */
    private notifyTestResult(proxyUrl: string, result: TestResult, isAuto: boolean): void {
        const sanitizedUrl = sanitizeProxyUrl(proxyUrl);

        if (isAuto) {
            // Brief notification for auto tests
            if (result.success) {
                Logger.log(`Auto test passed: ${sanitizedUrl}`);
                // Don't show notification for successful auto tests to avoid spam
            } else {
                Logger.warn(`Auto test failed: ${sanitizedUrl}`);
                // Only log, don't show notification for failed auto tests
                // The ProxyMonitor will handle state changes and notifications
            }
        } else {
            // Detailed notification for manual tests
            if (result.success) {
                this.userNotifier.showSuccess(
                    'connectionTest.successWithDuration',
                    { url: sanitizedUrl, duration: String(result.duration) }
                );
            } else {
                const i18n = I18nManager.getInstance();
                const firstErrorMessage = result.errors[0]?.message;
                const errorSummary = firstErrorMessage
                    ? (firstErrorMessage === 'Connection failed' ? i18n.t('error.connectionFailed') : firstErrorMessage)
                    : i18n.t('error.connectionFailed');
                this.userNotifier.showWarning(
                    'connectionTest.failedWithReason',
                    { url: sanitizedUrl, reason: errorSummary }
                );
            }
        }
    }
}
