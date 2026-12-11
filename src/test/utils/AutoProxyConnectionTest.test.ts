/**
 * The automatic connection test confirms an `unreachable` verdict with backoff
 * retests before it reports it (#150): one refused or unroutable test during a
 * network change must not turn Auto OFF.
 */

import * as assert from 'assert';
import * as fc from 'fast-check';
import * as sinon from 'sinon';
import {
    AutoConnectionTestOptions,
    testProxyConnectionAuto,
    UNREACHABLE_RETEST_DELAYS_MS,
    UNREACHABLE_RETEST_JITTER
} from '../../utils/AutoProxyConnectionTest';
import { DEFAULT_AUTO_TIMEOUT, DEFAULT_TEST_URLS } from '../../utils/ProxyConnectionDefaults';
import * as ProxyConnectionTest from '../../utils/ProxyConnectionTest';
import { Logger } from '../../utils/Logger';
import { proxyEndpointVerdict } from '../../utils/ProxyTestFailure';
import { ProxyTestFailureKind, TestResult } from '../../utils/ProxyTestTypes';

const PROXY = 'http://127.0.0.1:3128';

function failed(failureKind: ProxyTestFailureKind, proxyEndpointOk = false): TestResult {
    return {
        success: false,
        testUrls: [...DEFAULT_TEST_URLS],
        errors: DEFAULT_TEST_URLS.map(url => ({ url, message: `${failureKind} through ${PROXY}`, failureKind })),
        proxyUrl: PROXY,
        failureKind,
        proxyEndpointOk,
        timestamp: Date.now(),
        duration: 5
    };
}

const unreachable = (): TestResult => failed('endpointUnreachable');
const timedOut = (): TestResult => failed('timeout');
const authRequired = (): TestResult => failed('authRequired', true);
const alive = (): TestResult => ({
    success: true,
    testUrls: [...DEFAULT_TEST_URLS],
    errors: [],
    proxyUrl: PROXY,
    proxyEndpointOk: true,
    timestamp: Date.now(),
    duration: 5
});

suite('AutoProxyConnectionTest (#150)', () => {
    let sandbox: sinon.SinonSandbox;
    let attempts: sinon.SinonStub;
    let waits: number[];

    /** Options that record each wait instead of sleeping; random 0.5 means no jitter. */
    function recorded(extra: AutoConnectionTestOptions = {}): AutoConnectionTestOptions {
        return {
            sleep: async (ms: number) => {
                waits.push(ms);
            },
            random: () => 0.5,
            ...extra
        };
    }

    /** The parallel test answers with these results, one per attempt, in order. */
    function answer(...results: TestResult[]): TestResult[] {
        results.forEach((result, index) => attempts.onCall(index).resolves(result));
        attempts.callsFake(async () => {
            throw new Error(`unexpected attempt ${attempts.callCount}`);
        });
        return results;
    }

    setup(() => {
        sandbox = sinon.createSandbox();
        attempts = sandbox.stub(ProxyConnectionTest, 'testProxyConnectionParallel');
        waits = [];
    });

    teardown(() => {
        sandbox.restore();
    });

    test('the production backoff is 2, 4, 8 seconds with 25% jitter', () => {
        assert.deepStrictEqual([...UNREACHABLE_RETEST_DELAYS_MS], [2000, 4000, 8000]);
        assert.strictEqual(UNREACHABLE_RETEST_JITTER, 0.25);
    });

    test('a first result that is not unreachable is returned without a retest', async () => {
        for (const first of [alive(), authRequired(), timedOut(), failed('dns'), failed('protocol')]) {
            attempts.resetHistory();
            attempts.resetBehavior();
            waits = [];
            const [expected] = answer(first);

            const result = await testProxyConnectionAuto(PROXY, recorded());

            assert.strictEqual(result, expected, `${first.failureKind ?? 'success'} is returned as is`);
            assert.strictEqual(attempts.callCount, 1, `${first.failureKind ?? 'success'} is not retested`);
            assert.deepStrictEqual(waits, []);
        }
    });

    test('every attempt uses the default canaries at the auto timeout', async () => {
        answer(unreachable(), alive());

        await testProxyConnectionAuto(PROXY, recorded());

        assert.strictEqual(attempts.callCount, 2);
        for (const call of attempts.getCalls()) {
            assert.deepStrictEqual(call.args, [PROXY, [...DEFAULT_TEST_URLS], DEFAULT_AUTO_TIMEOUT]);
        }
    });

    test('an unreachable result that a retest contradicts is not reported (alive)', async () => {
        const [, second] = answer(unreachable(), alive());

        const result = await testProxyConnectionAuto(PROXY, recorded());

        assert.strictEqual(result, second);
        assert.strictEqual(proxyEndpointVerdict(result), 'alive');
        assert.strictEqual(attempts.callCount, 2);
        assert.deepStrictEqual(waits, [2000]);
    });

    test('an unreachable result that a retest contradicts is not reported (unknown)', async () => {
        const [, , third] = answer(unreachable(), unreachable(), timedOut());

        const result = await testProxyConnectionAuto(PROXY, recorded());

        assert.strictEqual(result, third);
        assert.strictEqual(proxyEndpointVerdict(result), 'unknown');
        assert.strictEqual(attempts.callCount, 3);
        assert.deepStrictEqual(waits, [2000, 4000]);
    });

    test('a proxy unreachable on every attempt is reported unreachable after three retests', async () => {
        const results = answer(unreachable(), unreachable(), unreachable(), unreachable());

        const result = await testProxyConnectionAuto(PROXY, recorded());

        assert.strictEqual(result, results[3], 'the last attempt is the evidence');
        assert.strictEqual(result.failureKind, 'endpointUnreachable');
        assert.strictEqual(proxyEndpointVerdict(result), 'unreachable');
        assert.strictEqual(attempts.callCount, 4);
        assert.deepStrictEqual(waits, [2000, 4000, 8000]);
    });

    test('an empty backoff tests once', async () => {
        const [first] = answer(unreachable());

        const result = await testProxyConnectionAuto(PROXY, recorded({ retestDelaysMs: [] }));

        assert.strictEqual(result, first);
        assert.strictEqual(attempts.callCount, 1);
        assert.deepStrictEqual(waits, []);
    });

    test('each wait stays within its base delay plus or minus the jitter', async () => {
        await fc.assert(
            fc.asyncProperty(
                fc.array(fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }), { minLength: 3, maxLength: 3 }),
                async randoms => {
                    attempts.resetHistory();
                    attempts.resetBehavior();
                    waits = [];
                    answer(unreachable(), unreachable(), unreachable(), unreachable());
                    let next = 0;

                    await testProxyConnectionAuto(PROXY, recorded({ random: () => randoms[next++] }));

                    assert.strictEqual(waits.length, 3);
                    waits.forEach((ms, index) => {
                        const base = UNREACHABLE_RETEST_DELAYS_MS[index];
                        assert.ok(ms >= Math.floor(base * 0.75) && ms <= Math.ceil(base * 1.25),
                            `wait ${index + 1} (${ms} ms) within ${base} ms +-25%`);
                    });
                    assert.ok(waits.reduce((sum, ms) => sum + ms, 0) <= 17500, 'all waits stay within 17.5 s');
                }
            ),
            { numRuns: 50 }
        );
    });

    test('the jitter is applied in both directions and clamped to 0-1', async () => {
        answer(unreachable(), unreachable(), unreachable(), unreachable());
        await testProxyConnectionAuto(PROXY, recorded({ random: () => 0 }));
        assert.deepStrictEqual(waits, [1500, 3000, 6000]);

        attempts.resetHistory();
        attempts.resetBehavior();
        waits = [];
        answer(unreachable(), unreachable(), unreachable(), unreachable());
        await testProxyConnectionAuto(PROXY, recorded({ random: () => 0.999999 }));
        assert.deepStrictEqual(waits, [2500, 5000, 10000]);

        attempts.resetHistory();
        attempts.resetBehavior();
        waits = [];
        answer(unreachable(), unreachable());
        await testProxyConnectionAuto(PROXY, recorded({ retestDelaysMs: [1000], jitter: 3, random: () => 0 }));
        assert.deepStrictEqual(waits, [0], 'a jitter above 1 never makes a wait negative');

        attempts.resetHistory();
        attempts.resetBehavior();
        waits = [];
        answer(unreachable(), unreachable());
        await testProxyConnectionAuto(PROXY, recorded({ retestDelaysMs: [1000], jitter: -1, random: () => 0 }));
        assert.deepStrictEqual(waits, [1000], 'a negative jitter means none');
    });

    test('retest log lines mask the proxy password', async () => {
        const secret = 's3cret-pass';
        const credentialed = `http://user:${secret}@127.0.0.1:3128`;
        const lines: string[] = [];
        const capture = (...args: unknown[]) => {
            lines.push(args.map(String).join(' '));
        };
        sandbox.stub(Logger, 'log').callsFake(capture);
        sandbox.stub(Logger, 'info').callsFake(capture);
        sandbox.stub(Logger, 'warn').callsFake(capture);

        answer(unreachable(), alive());
        await testProxyConnectionAuto(credentialed, recorded());
        attempts.resetHistory();
        attempts.resetBehavior();
        answer(unreachable(), unreachable(), unreachable(), unreachable());
        await testProxyConnectionAuto(credentialed, recorded());

        assert.ok(lines.some(line => /retest 1 of 3/.test(line)), 'each retest is logged');
        assert.ok(lines.some(line => /did not confirm it unreachable \(alive\)/.test(line)), 'a contradicting retest is logged');
        assert.ok(lines.some(line => /stayed unreachable through 3 retests/.test(line)), 'a confirmed verdict is logged');
        for (const line of lines) {
            assert.ok(!line.includes(secret), `log line leaks the password: ${line}`);
        }
    });
});
