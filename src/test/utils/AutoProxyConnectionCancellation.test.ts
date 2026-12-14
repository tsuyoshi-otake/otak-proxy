import * as assert from 'assert';
import { getEventListeners, once } from 'events';
import * as net from 'net';
import * as sinon from 'sinon';
import { testProxyConnectionAuto } from '../../utils/AutoProxyConnectionTest';
import * as ProxyConnectRequest from '../../utils/ProxyConnectRequest';
import { DEFAULT_TEST_URLS } from '../../utils/ProxyConnectionDefaults';
import * as ProxyConnectionTest from '../../utils/ProxyConnectionTest';
import { TestResult } from '../../utils/ProxyTestTypes';

const proxy = 'http://127.0.0.1:3128';
const refused: TestResult = {
    success: false,
    failureKind: 'endpointUnreachable',
    testUrls: [...DEFAULT_TEST_URLS],
    errors: []
};

suite('Auto proxy connection cancellation (#174)', function () {
    this.timeout(10000);
    let sandbox: sinon.SinonSandbox;
    let controller: AbortController;
    let signal: AbortSignal;

    setup(() => {
        sandbox = sinon.createSandbox();
        controller = new AbortController();
        signal = controller.signal;
    });

    teardown(() => {
        controller.abort();
        sandbox.restore();
    });

    test('a pre-cancelled check opens no sockets, even with a custom abort reason', async () => {
        const connect = sandbox.spy(ProxyConnectRequest, 'connectThroughProxy');
        controller.abort('manual Off');
        await assert.rejects(testProxyConnectionAuto(proxy, { signal }), { name: 'AbortError' });
        assert.strictEqual(connect.callCount, 0);
    });

    test('each retry reports its jittered wait, and Off clears the timer before a new attempt', async () => {
        const attempts = sandbox.stub(ProxyConnectionTest, 'testProxyConnectionParallel').resolves(refused);
        const clock = sandbox.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const onRetry = sandbox.spy();
        const pending = testProxyConnectionAuto(proxy, {
            signal, onRetry, retestDelaysMs: [100, 200, 400], random: () => 0, jitter: 0.25
        });
        await clock.tickAsync(75);
        assert.deepStrictEqual(onRetry.args, [[1, 3, 75], [2, 3, 150]]);
        assert.strictEqual(clock.countTimers(), 1);
        assert.strictEqual(getEventListeners(signal, 'abort').length, 1);

        controller.abort();
        await assert.rejects(pending, { name: 'AbortError' });
        assert.strictEqual(clock.countTimers(), 0);
        assert.strictEqual(getEventListeners(signal, 'abort').length, 0);
        await clock.tickAsync(1000);
        assert.strictEqual(attempts.callCount, 2);
    });

    test('cancelling from the retry callback never begins the wait', async () => {
        sandbox.stub(ProxyConnectionTest, 'testProxyConnectionParallel').resolves(refused);
        const sleep = sandbox.stub().resolves();
        await assert.rejects(testProxyConnectionAuto(proxy, {
            signal, sleep, onRetry: () => controller.abort()
        }), { name: 'AbortError' });
        assert.strictEqual(sleep.callCount, 0);
    });

    test('a late completion of an injected sleep cannot restart a cancelled check', async () => {
        const attempts = sandbox.stub(ProxyConnectionTest, 'testProxyConnectionParallel').resolves(refused);
        let finishWait!: () => void;
        const pending = testProxyConnectionAuto(proxy, {
            signal,
            sleep: () => new Promise<void>(resolve => {
                finishWait = resolve;
                controller.abort();
            })
        });
        await assert.rejects(pending, { name: 'AbortError' });
        finishWait();
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.strictEqual(attempts.callCount, 1);
        assert.strictEqual(getEventListeners(signal, 'abort').length, 0);
    });

    test('a completed check leaves no abort listener or timeout', async () => {
        const clock = sandbox.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        sandbox.stub(ProxyConnectRequest, 'connectThroughProxy').callsFake(() => ({
            result: Promise.resolve({ statusCode: 200, statusMessage: 'Connection Established' }),
            cancel: () => {}
        }));
        const result = await testProxyConnectionAuto(proxy, { signal });
        assert.strictEqual(result.success, true);
        assert.strictEqual(getEventListeners(signal, 'abort').length, 0);
        assert.strictEqual(clock.countTimers(), 0);
    });

    test('abort closes all unanswered CONNECT sockets without publishing a failure or retrying', async () => {
        const sockets = new Set<net.Socket>();
        let requests = 0;
        const server = net.createServer(socket => {
            sockets.add(socket);
            socket.once('close', () => sockets.delete(socket));
            socket.on('error', () => socket.destroy());
            socket.once('data', () => {
                if (++requests === DEFAULT_TEST_URLS.length) {
                    controller.abort();
                }
            });
        });
        const onRetry = sandbox.spy();
        try {
            server.listen(0, '127.0.0.1');
            await once(server, 'listening');
            const address = server.address() as net.AddressInfo;
            const pending = testProxyConnectionAuto(`http://127.0.0.1:${address.port}`, { signal, onRetry });
            await assert.rejects(pending, { name: 'AbortError' });
            assert.strictEqual(getEventListeners(signal, 'abort').length, 0);
            assert.strictEqual(onRetry.callCount, 0);
            assert.strictEqual(requests, DEFAULT_TEST_URLS.length);
            await Promise.all([...sockets].map(socket => new Promise<void>((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('cancelled socket remained open')), 2000);
                socket.once('close', () => {
                    clearTimeout(timer);
                    resolve();
                });
            })));
            assert.strictEqual(sockets.size, 0);
        } finally {
            for (const socket of sockets) {
                socket.destroy();
            }
            server.close();
        }
    });
});
