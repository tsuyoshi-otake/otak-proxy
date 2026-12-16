import * as assert from 'assert';
import * as sinon from 'sinon';
import type { ProxyActivity } from '../../core/types';
import { UserNotifier } from '../../errors/UserNotifier';
import { ProxyChangeLogger } from '../../monitoring/ProxyChangeLogger';
import { ProxyConnectionTester } from '../../monitoring/ProxyConnectionTester';
import { ProxyMonitor } from '../../monitoring/ProxyMonitor';
import * as AutoTest from '../../utils/AutoProxyConnectionTest';
import type { TestResult } from '../../utils/ProxyTestTypes';
import { InputSanitizer } from '../../validation/InputSanitizer';

suite('ProxyMonitor connection progress and schedule (#174)', () => {
    const proxy = 'http://proxy.test:8080';
    const initialTime = 1_000_000;
    let sandbox: sinon.SinonSandbox;
    let clock: sinon.SinonFakeTimers;
    let tester: ProxyConnectionTester;
    let monitor: ProxyMonitor;
    let detected: string | null;
    let activity: Array<ProxyActivity | undefined>;

    function success(): TestResult {
        return { success: true, proxyUrl: proxy, timestamp: Date.now(), testUrls: [], errors: [] };
    }

    setup(() => {
        sandbox = sinon.createSandbox();
        clock = sandbox.useFakeTimers({ now: initialTime, toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
        tester = new ProxyConnectionTester(sandbox.createStubInstance(UserNotifier) as unknown as UserNotifier);
        detected = null;
        monitor = new ProxyMonitor(
            { detectSystemProxy: async () => detected },
            new ProxyChangeLogger(new InputSanitizer()),
            { pollingInterval: 10_000, connectionTestInterval: 30_000, debounceDelay: 1000 },
            tester
        );
        activity = [];
        monitor.on('connectionActivity', update => activity.push(update));
    });

    teardown(() => {
        monitor.stop();
        sandbox.restore();
    });

    test('the fallback already tested at toggle waits for the first eligible poll; blur changes its cadence', async () => {
        const retest = sandbox.stub().resolves('waiting');
        monitor.setNoSystemProxyTest(retest);
        monitor.start({ fallbackTestedAt: initialTime });
        assert.strictEqual(monitor.getState().nextConnectionTestAt, initialTime + 31_000);
        await clock.tickAsync(30_999);
        assert.strictEqual(retest.callCount, 0);
        await clock.tickAsync(1);
        assert.strictEqual(retest.callCount, 1);
        assert.strictEqual(monitor.getState().nextConnectionTestAt, initialTime + 61_000);
        monitor.setWindowFocused(false);
        assert.strictEqual(monitor.getState().nextConnectionTestAt, initialTime + 152_000);
        monitor.updateConfig({ enableConnectionTest: false });
        assert.strictEqual(monitor.getState().nextConnectionTestAt, undefined);
        monitor.stop();
        monitor.updateConfig({ enableConnectionTest: true });
        assert.strictEqual(monitor.getState().nextConnectionTestAt, undefined);
    });

    test('no active proxy or an already engaged fallback has no scheduled connection test', () => {
        monitor.setNoSystemProxyTest(async () => 'skipped');
        monitor.start();
        assert.strictEqual(monitor.getState().nextConnectionTestAt, undefined);
        monitor.stop();
        monitor.start({ fallbackTestedAt: initialTime, fallbackActive: true });
        assert.strictEqual(monitor.getState().nextConnectionTestAt, undefined);
    });

    test('scheduled tests use their own timer; a normal successful check shows no transient activity', async () => {
        detected = proxy;
        monitor.updateConfig({ pollingInterval: 60_000 });
        sandbox.stub(AutoTest, 'testProxyConnectionAuto').callsFake(async () => success());
        monitor.start();
        monitor.triggerCheck('focus');
        await clock.tickAsync(1000);
        assert.strictEqual(monitor.getState().nextConnectionTestAt, initialTime + 31_000);
        await clock.tickAsync(30_000);
        assert.strictEqual(monitor.getState().nextConnectionTestAt, initialTime + 61_000);
        assert.deepStrictEqual(activity, []);
        monitor.stop();
        assert.strictEqual(monitor.getState().nextConnectionTestAt, undefined);
    });

    test('a retry announces its actual jittered due time and clears before returning to idle', async () => {
        detected = proxy;
        sandbox.stub(AutoTest, 'testProxyConnectionAuto').callsFake(async (_url, options) => {
            options?.onRetry?.(1, 3, 1732);
            return success();
        });
        monitor.start();
        monitor.triggerCheck('focus');
        await clock.tickAsync(1000);
        assert.deepStrictEqual(activity, [
            { kind: 'retrying', attempt: 1, total: 3, retryAt: initialTime + 2732 },
            undefined
        ]);
    });

    test('Off aborts a pending retry; a late return after restart cannot publish progress or results', async () => {
        detected = proxy;
        let held: AutoTest.AutoConnectionTestOptions | undefined;
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        sandbox.stub(AutoTest, 'testProxyConnectionAuto').callsFake(async (_url, options) => {
            held = options;
            options?.onRetry?.(1, 3, 2000);
            await gate;
            options?.onRetry?.(2, 3, 4000);
            return success();
        });
        const completed = sandbox.spy();
        monitor.on('proxyTestComplete', completed);
        monitor.on('proxyChanged', completed);
        monitor.on('checkComplete', completed);
        monitor.start();
        monitor.triggerCheck('focus');
        await clock.tickAsync(1000);
        assert.strictEqual(activity[0]?.kind, 'retrying');
        monitor.stop();
        assert.strictEqual(held?.signal?.aborted, true);
        assert.strictEqual(activity[1], undefined);
        monitor.start();
        release();
        await clock.tickAsync(1);
        assert.strictEqual(activity.length, 2);
        assert.strictEqual(completed.callCount, 0);
        assert.strictEqual(tester.getLastTestResult(proxy), undefined);
        assert.strictEqual(tester.isTestInProgress(), false);
    });
});
