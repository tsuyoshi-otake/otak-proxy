/**
 * @file AutoProxyConnectionTest
 * @description The automatic (background) proxy connection test (#150).
 *
 * One parallel test at the auto timeout decides most cases. A result that
 * proves the endpoint unreachable is only a first sign: a refused or
 * unroutable connection is also what a Wi-Fi roam, a resume from sleep, a VPN
 * reconnect, or a proxy that is restarting looks like for a few seconds. Auto:
 * OFF removes the proxy from Git, npm, VS Code, and the terminal until the
 * next periodic test proves it alive, so an `unreachable` verdict is retested
 * after a backoff and returned only when every attempt agrees.
 */

import { Logger } from './Logger';
import { getDefaultAutoTimeout, getDefaultTestUrls, ProxyTestAbortError, testProxyConnectionParallel } from './ProxyConnectionTest';
import { proxyEndpointVerdict } from './ProxyTestFailure';
import { TestResult } from './ProxyTestTypes';
import { sanitizeProxyUrl } from './ProxyUrlUtils';

/**
 * Waits before each confirmation retest; the length bounds the retests. With
 * the jitter the waits add up to 10.5-17.5 s, so a proxy that stays down is
 * reported unreachable at most ~32 s after the first test starts (four tests
 * of at most 3.5 s each). A refused connection fails at once: ~14 s.
 */
export const UNREACHABLE_RETEST_DELAYS_MS: readonly number[] = [2000, 4000, 8000];

/**
 * Each wait moves by up to this fraction either way, so the windows that saw
 * the same network blip do not retest the proxy in lockstep.
 */
export const UNREACHABLE_RETEST_JITTER = 0.25;

export interface AutoConnectionTestOptions {
    /** Waits before each retest, in milliseconds. Default: UNREACHABLE_RETEST_DELAYS_MS. */
    readonly retestDelaysMs?: readonly number[];
    /** Fraction each wait may move either way, clamped to 0-1. Default: UNREACHABLE_RETEST_JITTER. */
    readonly jitter?: number;
    /** Resolves after the given milliseconds. Default: a timer. */
    readonly sleep?: (ms: number) => Promise<void>;
    /** A uniform random number in [0, 1). Default: Math.random. */
    readonly random?: () => number;
    /** Abort a pending CONNECT or backoff. Cancellation rejects with AbortError. */
    readonly signal?: AbortSignal;
    /** Called before each backoff, with a one-based retest number and the jittered wait. */
    readonly onRetry?: (attempt: number, total: number, delayMs: number) => void;
}

/**
 * Tests the proxy the way every automatic path does (#150): the default
 * canaries in parallel at the auto timeout and, while the verdict is
 * `unreachable`, a retest after each wait. Returns the first result whose
 * verdict is not `unreachable` (`alive` or `unknown`), or the last result when
 * every attempt was unreachable.
 *
 * The returned result is one attempt's, unchanged: its timestamp and duration
 * are that attempt's, and its verdict is the evidence the caller decides
 * Auto: OFF on. Manual tests do not use this: the user is waiting for them,
 * and their result never turns Auto OFF.
 */
export async function testProxyConnectionAuto(
    proxyUrl: string,
    options: AutoConnectionTestOptions = {}
): Promise<TestResult> {
    const delays = options.retestDelaysMs ?? UNREACHABLE_RETEST_DELAYS_MS;
    const jitter = options.jitter ?? UNREACHABLE_RETEST_JITTER;
    const random = options.random ?? Math.random;

    let result = await testOnce(proxyUrl, options.signal);
    for (let retest = 1; retest <= delays.length; retest++) {
        if (proxyEndpointVerdict(result) !== 'unreachable') {
            return result;
        }

        const waitMs = jitteredDelay(delays[retest - 1], jitter, random);
        Logger.log(`Proxy ${sanitizeProxyUrl(proxyUrl)} looks unreachable; retest ${retest} of ${delays.length} in ${waitMs} ms`);
        options.onRetry?.(retest, delays.length, waitMs);
        await wait(waitMs, options);
        result = await testOnce(proxyUrl, options.signal);

        const verdict = proxyEndpointVerdict(result);
        if (verdict !== 'unreachable') {
            Logger.log(`Proxy ${sanitizeProxyUrl(proxyUrl)}: retest ${retest} of ${delays.length} did not confirm it unreachable (${verdict})`);
        }
    }

    if (delays.length > 0 && proxyEndpointVerdict(result) === 'unreachable') {
        Logger.warn(`Proxy ${sanitizeProxyUrl(proxyUrl)} stayed unreachable through ${delays.length} retests`);
    }
    return result;
}

async function testOnce(proxyUrl: string, signal?: AbortSignal): Promise<TestResult> {
    const args = [proxyUrl, getDefaultTestUrls(), getDefaultAutoTimeout()] as const;
    if (!signal) {
        return testProxyConnectionParallel(...args);
    }
    const result = await testProxyConnectionParallel(...args, signal);
    if (signal.aborted) {
        throw new ProxyTestAbortError();
    }
    return result;
}

/** `baseMs` moved by up to `jitter` either way; the clamp keeps the factor within 0-2. */
function jitteredDelay(baseMs: number, jitter: number, random: () => number): number {
    const spread = Math.min(Math.max(jitter, 0), 1);
    return Math.round(baseMs * (1 + spread * (2 * random() - 1)));
}

async function wait(ms: number, { signal, sleep }: AutoConnectionTestOptions): Promise<void> {
    if (signal?.aborted) {
        throw new ProxyTestAbortError();
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
        await new Promise<void>((resolve, reject) => {
            if (signal) {
                onAbort = () => reject(new ProxyTestAbortError());
                signal.addEventListener('abort', onAbort, { once: true });
            }
            if (sleep) {
                // A test may supply a pending sleep. Observe its eventual
                // result even when the caller has already cancelled the wait.
                sleep(ms).then(resolve, reject);
            } else {
                timer = setTimeout(resolve, ms);
            }
        });
    } finally {
        clearTimeout(timer);
        if (onAbort) {
            signal?.removeEventListener('abort', onAbort);
        }
    }
}
