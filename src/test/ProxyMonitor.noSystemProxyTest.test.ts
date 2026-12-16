/**
 * A check that detects no system proxy runs the monitor's no-system-proxy
 * test — the manual fallback retest that Auto: OFF is waiting for — on the
 * cadence of the proxy connection test (#152).
 *
 * Before #152 such a check stopped the scheduler and tested nothing, so Auto:
 * OFF without a system proxy stayed OFF until a toggle, a restart, or a system
 * proxy change. The retest itself (what it tests, when it leaves Auto: OFF) is
 * SystemProxyUpdateService's; this file covers when the monitor runs it.
 */
import * as assert from 'assert';
import * as sinon from 'sinon';
import { captureLogicalGeneration } from '../core/LogicalGeneration';
import { ProxyMode, ProxyState } from '../core/types';
import { ProxyChangeLogger } from '../monitoring/ProxyChangeLogger';
import { ProxyConnectionTester } from '../monitoring/ProxyConnectionTester';
import { ProxyMonitor } from '../monitoring/ProxyMonitor';
import { ProxyCheckTrigger, ProxyDetectionResult, ProxyMonitorConfig } from '../monitoring/ProxyMonitorTypes';
import { TestResult } from '../utils/ProxyUtils';
import { InputSanitizer } from '../validation/InputSanitizer';

type Detection = Pick<ProxyDetectionResult, 'proxyUrl' | 'source' | 'kind' | 'capability'>;

const DIRECT: Detection = { proxyUrl: null, source: null, kind: 'direct', capability: 'supported' };
const PAC: Detection = { proxyUrl: null, source: 'windows', kind: 'pac', capability: 'unsupported' };
const WPAD: Detection = { proxyUrl: null, source: 'windows', kind: 'wpad', capability: 'unsupported' };
const PROXY: Detection = { proxyUrl: 'http://proxy.corp.test:8080', source: 'windows', kind: 'singleProxy', capability: 'supported' };

const POLLING_INTERVAL_MS = 30_000;
const TEST_INTERVAL_MS = 60_000;

suite('ProxyMonitor: the test for checks without a system proxy (#152)', () => {
    let clock: sinon.SinonFakeTimers;

    setup(() => {
        // Only the clock the due check reads; the checks themselves run on real timers.
        clock = sinon.useFakeTimers({ now: 1_000_000, toFake: ['Date'] });
    });

    teardown(() => {
        clock.restore();
    });

    function harness(options: { enableConnectionTest?: boolean; withTest?: boolean } = {}) {
        let next: Detection | Error = DIRECT;
        let busy = false;
        let outcome: boolean | Error = true;
        let gate: Promise<void> | undefined;
        const proxyTests: string[] = [];
        /** When each run of the no-system-proxy test started. */
        const runs: number[] = [];

        const tester = {
            testProxyAuto: async (proxyUrl: string): Promise<TestResult> => {
                proxyTests.push(proxyUrl);
                return { success: true, proxyUrl, testUrls: [], errors: [], timestamp: Date.now(), duration: 0 };
            },
            isTestInProgress: () => busy
        } as unknown as ProxyConnectionTester;

        const monitor = new ProxyMonitor(
            {
                detectSystemProxy: async () => null,
                detectSystemProxyWithSource: async () => {
                    if (next instanceof Error) {
                        throw next;
                    }
                    return next;
                }
            } as never,
            new ProxyChangeLogger(new InputSanitizer()),
            {
                maxRetries: 0,
                debounceDelay: 10,
                pollingInterval: POLLING_INTERVAL_MS,
                connectionTestInterval: TEST_INTERVAL_MS,
                enableConnectionTest: options.enableConnectionTest ?? true
            } as Partial<ProxyMonitorConfig> as never,
            tester
        );
        monitor.setGenerationCapture(async () => captureLogicalGeneration({ mode: ProxyMode.Auto } as ProxyState));
        if (options.withTest !== false) {
            monitor.setNoSystemProxyTest(async () => {
                runs.push(Date.now());
                await gate;
                if (outcome instanceof Error) {
                    throw outcome;
                }
                return outcome ? 'waiting' : 'skipped';
            });
        }

        return {
            monitor,
            runs,
            proxyTests,
            detect(detection: Detection | Error): void {
                next = detection;
            },
            setBusy(value: boolean): void {
                busy = value;
            },
            /** What the next runs resolve to: whether they tested, or the error they throw. */
            answer(value: boolean | Error): void {
                outcome = value;
            },
            /** Holds the next runs until the returned function is called. */
            hold(): () => void {
                let release!: () => void;
                gate = new Promise(resolve => {
                    release = resolve;
                });
                return () => {
                    gate = undefined;
                    release();
                };
            },
            check(trigger: ProxyCheckTrigger): Promise<ProxyDetectionResult> {
                return (monitor as unknown as { executeCheck(trigger: string): Promise<ProxyDetectionResult> })
                    .executeCheck(trigger);
            }
        };
    }

    async function until(condition: () => boolean): Promise<void> {
        for (let turn = 0; turn < 100 && !condition(); turn++) {
            await new Promise(resolve => setImmediate(resolve));
        }
        assert.ok(condition(), 'the condition never became true');
    }

    test('a polling check runs it, and again only once the test interval has passed since the last run started', async () => {
        const window = harness();

        await window.check('polling');
        assert.strictEqual(window.runs.length, 1);

        clock.tick(TEST_INTERVAL_MS - 1);
        await window.check('polling');
        assert.strictEqual(window.runs.length, 1, 'inside the test interval');

        clock.tick(1);
        await window.check('polling');
        assert.strictEqual(window.runs.length, 2, 'the test interval has passed');
    });

    test('a focus or configuration check runs it at once, inside the test interval', async () => {
        const window = harness();

        await window.check('polling');
        await window.check('focus');
        await window.check('config');

        assert.strictEqual(window.runs.length, 3);
    });

    test('an unfocused window waits four times the test interval', async () => {
        const window = harness();
        window.monitor.setWindowFocused(false);

        await window.check('polling');
        clock.tick(TEST_INTERVAL_MS);
        await window.check('polling');
        assert.strictEqual(window.runs.length, 1, 'one focused interval is not enough');

        clock.tick(3 * TEST_INTERVAL_MS);
        await window.check('polling');
        assert.strictEqual(window.runs.length, 2);
    });

    test('a run that tested nothing does not restart the test interval', async () => {
        const window = harness();
        window.answer(false);

        await window.check('polling');
        await window.check('polling');
        assert.strictEqual(window.runs.length, 2, 'nothing was tested, so the next poll asks again');

        window.answer(true);
        await window.check('polling');
        await window.check('polling');
        assert.strictEqual(window.runs.length, 3, 'a run that tested restarts the interval');
    });

    test('a run that throws is logged, counts for the test interval, and the check still completes', async () => {
        const window = harness();
        window.answer(new Error('state store unavailable'));
        let completed = 0;
        window.monitor.on('checkComplete', () => {
            completed++;
        });

        const result = await window.check('polling');
        assert.strictEqual(result.success, true);
        assert.strictEqual(completed, 1);

        await window.check('polling');
        assert.strictEqual(window.runs.length, 1, 'a failure that repeats waits for the test interval');
    });

    test('it does not run while a connection test is running', async () => {
        const window = harness();

        window.setBusy(true);
        await window.check('focus');
        assert.strictEqual(window.runs.length, 0);

        window.setBusy(false);
        await window.check('focus');
        assert.strictEqual(window.runs.length, 1);
    });

    test('two never run at once: a check while one runs does not start another', async () => {
        const window = harness();
        const release = window.hold();

        const first = window.check('focus');
        await until(() => window.runs.length === 1);
        const second = await window.check('focus');
        release();
        await first;

        assert.strictEqual(second.success, false, 'the second check finds the first in progress');
        assert.strictEqual(window.runs.length, 1);
    });

    test('a detected proxy is tested itself; the test without a system proxy does not run', async () => {
        const window = harness();
        window.detect(PROXY);

        await window.check('focus');

        assert.deepStrictEqual(window.proxyTests, [PROXY.proxyUrl]);
        assert.strictEqual(window.runs.length, 0);
    });

    for (const autoConfig of [PAC, WPAD]) {
        test(`${autoConfig.kind} still checks a waiting fallback when due and on focus (#176)`, async () => {
            const window = harness();
            window.detect(autoConfig);

            await window.check('polling');
            await window.check('polling');
            assert.strictEqual(window.runs.length, 1);
            clock.tick(TEST_INTERVAL_MS);
            await window.check('polling');
            await window.check('focus');
            assert.strictEqual(window.runs.length, 3);
            assert.deepStrictEqual(window.proxyTests, []);
        });
    }

    test('a check that reports the system proxy lost leaves the fallback to proxyChanged; the next check runs it', async () => {
        const window = harness();
        window.detect(PROXY);
        await window.check('focus');

        window.detect(DIRECT);
        await window.check('focus');
        assert.strictEqual(window.runs.length, 0, 'the proxyChanged handler resolves the fallback itself');

        await window.check('focus');
        assert.strictEqual(window.runs.length, 1);
    });

    test('a check that reports a PAC removed leaves it to proxyChanged; the next check runs it', async () => {
        const window = harness();
        window.detect(PAC);
        await window.check('focus');
        const beforeRemoval = window.runs.length;

        window.detect(DIRECT);
        await window.check('focus');
        assert.strictEqual(window.runs.length, beforeRemoval);

        await window.check('focus');
        assert.strictEqual(window.runs.length, beforeRemoval + 1);
    });

    test('it does not run while connection tests are disabled, and runs once they are enabled again', async () => {
        const window = harness({ enableConnectionTest: false });

        await window.check('focus');
        assert.strictEqual(window.runs.length, 0);

        window.monitor.updateConfig({ enableConnectionTest: true });
        await window.check('focus');
        assert.strictEqual(window.runs.length, 1);
    });

    test('a failed detection does not run it', async () => {
        const window = harness();
        window.detect(new Error('the platform query failed'));

        const result = await window.check('focus');

        assert.strictEqual(result.success, false);
        assert.strictEqual(window.runs.length, 0);
    });

    test('without a test set, a check without a system proxy completes as before', async () => {
        const window = harness({ withTest: false });

        const result = await window.check('focus');

        assert.strictEqual(result.success, true);
        assert.deepStrictEqual(window.proxyTests, []);
    });
});
