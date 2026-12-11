/**
 * #152 end to end: Auto: OFF with no system proxy is retested in the
 * background, and Auto returns on the manual fallback once the fallback takes
 * the connection, without a toggle.
 *
 * The extension's own wiring (ExtensionInitializer → ProxyMonitor →
 * SystemProxyUpdateService), a revision-checked state store, and real CONNECT
 * sockets on 127.0.0.1. Only DNS is simulated: the tester connects to the
 * local endpoint that currently answers for the fallback URL, so one URL can
 * change behavior between checks the way a network change does.
 */
import * as assert from 'assert';
import * as http from 'http';
import * as net from 'net';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { ExtensionInitializer } from '../../core/ExtensionInitializer';
import { InitializerContext } from '../../core/ExtensionInitializerTypes';
import { ProxyMode, ProxyState } from '../../core/types';
import { ProxyChangeLogger } from '../../monitoring/ProxyChangeLogger';
import { testProxyConnectionParallel } from '../../utils/ProxyConnectionTest';
import { TestResult } from '../../utils/ProxyUtils';
import { InputSanitizer } from '../../validation/InputSanitizer';

suite('Auto: OFF without a system proxy retests the manual fallback (#152)', function() {
    this.timeout(15000);

    const fallback = 'http://fallback.example.com:3128';
    const testTimeoutMs = 500;
    const dnsTarget = 'http://no-such-host.invalid:8080';

    type Apply = { url: string; enabled: boolean; autoModeOffAtApply: boolean | undefined };

    let sandbox: sinon.SinonSandbox;
    let configValues: Record<string, unknown>;
    let initializer: ExtensionInitializer | undefined;
    let hangServer: net.Server;
    let hangSockets: net.Socket[];
    let authServer: http.Server;
    let hangTarget: string;
    let authTarget: string;
    let refusedTarget: string;

    async function listen(server: net.Server): Promise<number> {
        return new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', () => {
                server.removeListener('error', reject);
                const address = server.address();
                if (typeof address === 'object' && address !== null) {
                    resolve(address.port);
                    return;
                }
                reject(new Error('Unable to determine test proxy port'));
            });
        });
    }

    async function close(server: net.Server): Promise<void> {
        const closable = server as net.Server & { closeAllConnections?: () => void };
        closable.closeAllConnections?.();
        await new Promise<void>((resolve, reject) => {
            server.close(error => error ? reject(error) : resolve());
        });
    }

    suiteSetup(async () => {
        // Takes the TCP connection and never answers CONNECT: the proxy is
        // alive, the canary behind it is what hangs.
        hangSockets = [];
        hangServer = net.createServer(socket => {
            hangSockets.push(socket);
        });
        hangTarget = `http://127.0.0.1:${await listen(hangServer)}`;

        authServer = http.createServer();
        authServer.on('connect', (_request, socket) => {
            socket.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
            socket.destroy();
        });
        authTarget = `http://127.0.0.1:${await listen(authServer)}`;

        const closed = net.createServer();
        refusedTarget = `http://127.0.0.1:${await listen(closed)}`;
        await close(closed);
    });

    suiteTeardown(async () => {
        for (const socket of hangSockets) {
            socket.destroy();
        }
        await close(hangServer);
        await close(authServer);
    });

    setup(() => {
        sandbox = sinon.createSandbox();
        configValues = {
            enableFallback: true,
            autoTestEnabled: true,
            testInterval: 60,
            pollingInterval: 30
        };
        sandbox.stub(vscode.workspace, 'getConfiguration').returns({
            get: (key: string, defaultValue?: unknown) =>
                Object.prototype.hasOwnProperty.call(configValues, key) ? configValues[key] : defaultValue,
            has: () => true,
            inspect: () => undefined,
            update: () => Promise.resolve()
        } as unknown as vscode.WorkspaceConfiguration);
    });

    teardown(async () => {
        await initializer?.stopSystemProxyMonitoring();
        initializer = undefined;
        sandbox.restore();
    });

    /** One extension window that detects no system proxy. */
    function harness(initial: ProxyState) {
        let stored: ProxyState = { ...initial, revision: 1 };
        const applies: Apply[] = [];
        const notices: string[] = [];
        const tested: string[] = [];
        const routes = new Map<string, string>();
        /** Runs inside the next connection test, before it connects: another writer's turn. */
        let duringNextTest: (() => Promise<void>) | undefined;

        const store = {
            getState: async (): Promise<ProxyState> => ({ ...stored }),
            saveState: async (next: ProxyState): Promise<void> => {
                stored = { ...next, revision: Math.max(stored.revision ?? 0, next.revision ?? 0) + 1 };
            },
            commitState: async (expectedRevision: number, next: ProxyState) => {
                if ((stored.revision ?? 0) !== expectedRevision) {
                    return { kind: 'superseded' as const, current: { ...stored } };
                }
                stored = { ...next, revision: expectedRevision + 1 };
                return { kind: 'committed' as const, revision: expectedRevision + 1, state: { ...stored } };
            }
        };

        const sanitizer = new InputSanitizer();
        const context = {
            extensionContext: {} as vscode.ExtensionContext,
            proxyStateManager: store,
            proxyApplier: {},
            applyProxySettings: async (url: string, enabled: boolean) => {
                applies.push({ url, enabled, autoModeOffAtApply: stored.autoModeOff });
                return true;
            },
            systemProxyDetector: {
                updateDetectionPriority: () => undefined,
                detectSystemProxy: async () => null,
                detectSystemProxyWithSource: async () => ({
                    proxyUrl: null,
                    source: null,
                    kind: 'direct',
                    capability: 'supported'
                })
            },
            userNotifier: {
                showSuccess: (key: string) => {
                    notices.push(key);
                },
                showWarning: (key: string) => {
                    notices.push(key);
                }
            },
            sanitizer,
            proxyChangeLogger: new ProxyChangeLogger(sanitizer),
            updateStatusBar: () => undefined,
            publishProxyState: async () => undefined
        } as unknown as InitializerContext;

        const window = new ExtensionInitializer(context);
        initializer = window;
        const monitor = window.initializeProxyMonitor();
        sandbox.stub(window.getConnectionTester()!, 'testProxyAuto').callsFake(async (proxyUrl: string): Promise<TestResult> => {
            tested.push(proxyUrl);
            const writer = duringNextTest;
            duringNextTest = undefined;
            await writer?.();
            const target = routes.get(proxyUrl);
            assert.ok(target, `no route for ${proxyUrl}`);
            const result = await testProxyConnectionParallel(target, ['https://www.github.com'], testTimeoutMs);
            return { ...result, proxyUrl };
        });

        return {
            applies,
            notices,
            tested,
            state: () => stored,
            /** The local endpoint that answers for `proxyUrl` from now on. */
            route(proxyUrl: string, target: string): void {
                routes.set(proxyUrl, target);
            },
            /** A commit by another writer (toggle, sync), the way the state store applies it. */
            write: (change: (current: ProxyState) => ProxyState) => store.saveState(change({ ...stored })),
            duringNextTest(writer: () => Promise<void>): void {
                duringNextTest = writer;
            },
            /** One monitor check; resolves after the events it emitted were handled. */
            async check(trigger: 'polling' | 'focus'): Promise<void> {
                await (monitor as unknown as { executeCheck(trigger: string): Promise<unknown> }).executeCheck(trigger);
                await (window as unknown as { proxyMonitorEventQueue: Promise<void> }).proxyMonitorEventQueue;
            }
        };
    }

    /** Auto: OFF because the fallback did not answer: no system proxy, nothing applied. */
    const offWithoutSystemProxy = (overrides: Partial<ProxyState> = {}): ProxyState => ({
        mode: ProxyMode.Auto,
        autoModeOff: true,
        manualProxyUrl: fallback,
        usingFallbackProxy: false,
        lastDetectionKind: 'direct',
        lastDetectionCapability: 'supported',
        gitConfigured: false,
        npmConfigured: false,
        vscodeConfigured: false,
        ...overrides
    });
    const enables = (applies: Apply[]) => applies.filter(apply => apply.enabled);
    const assertNoEnableUnderAutoOff = (applies: Apply[]) => {
        for (const apply of enables(applies)) {
            assert.strictEqual(apply.autoModeOffAtApply, false, `enabled ${apply.url} under Auto: OFF`);
        }
    };
    const assertStillOff = (window: ReturnType<typeof harness>) => {
        assert.strictEqual(window.state().autoModeOff, true);
        assert.strictEqual(window.state().autoProxyUrl, undefined);
        assert.strictEqual(window.state().usingFallbackProxy, false);
        assert.strictEqual(enables(window.applies).length, 0);
    };

    test('a fallback that refused the connection is retested, and Auto returns on it once it takes the connection', async () => {
        const window = harness(offWithoutSystemProxy());

        window.route(fallback, refusedTarget);
        await window.check('polling');
        assertStillOff(window);

        window.route(fallback, hangTarget);
        await window.check('focus');

        assertNoEnableUnderAutoOff(window.applies);
        assert.deepStrictEqual(enables(window.applies).map(apply => apply.url), [fallback]);
        assert.strictEqual(window.state().autoModeOff, false);
        assert.strictEqual(window.state().autoProxyUrl, fallback);
        assert.strictEqual(window.state().usingFallbackProxy, true);
        assert.strictEqual(window.state().fallbackProxyUrl, fallback);
        assert.strictEqual(window.state().lastDetectionSource, 'fallback');
        assert.strictEqual(window.state().convergencePending, false);
        assert.deepStrictEqual(window.notices, ['fallback.usingManualProxy']);
        assert.deepStrictEqual(window.tested, [fallback, fallback]);
    });

    test('a 407 from the fallback is proof it answers: Auto returns on it', async () => {
        const window = harness(offWithoutSystemProxy());

        window.route(fallback, authTarget);
        await window.check('focus');

        assertNoEnableUnderAutoOff(window.applies);
        assert.deepStrictEqual(enables(window.applies).map(apply => apply.url), [fallback]);
        assert.strictEqual(window.state().autoModeOff, false);
        assert.strictEqual(window.state().usingFallbackProxy, true);
    });

    test('a DNS failure proves nothing: the fallback is retested and Auto stays OFF (#97)', async () => {
        const window = harness(offWithoutSystemProxy());

        window.route(fallback, dnsTarget);
        await window.check('focus');

        assert.deepStrictEqual(window.tested, [fallback]);
        assertStillOff(window);
        assert.deepStrictEqual(window.applies, [], 'a retest that changes nothing writes nothing');
        assert.deepStrictEqual(window.notices, []);
    });

    test('a polling check retests once per test interval; a focus check retests at once', async () => {
        const window = harness(offWithoutSystemProxy());
        window.route(fallback, refusedTarget);

        await window.check('polling');
        assert.strictEqual(window.tested.length, 1, 'the first polling check retests');

        await window.check('polling');
        assert.strictEqual(window.tested.length, 1, 'the next poll is inside the 60 s test interval');

        await window.check('focus');
        assert.strictEqual(window.tested.length, 2, 'refocusing the window retests at once');
        assertStillOff(window);
    });

    test('a toggle during the retest wins: the fallback that answered is not applied', async () => {
        const window = harness(offWithoutSystemProxy());
        window.route(fallback, hangTarget);
        window.duringNextTest(() => window.write(current => ({ ...current, mode: ProxyMode.Off })));

        await window.check('focus');

        assert.deepStrictEqual(window.tested, [fallback]);
        assert.strictEqual(window.state().mode, ProxyMode.Off);
        assert.strictEqual(window.state().usingFallbackProxy, false);
        assert.deepStrictEqual(window.applies, []);
        assert.deepStrictEqual(window.notices, []);
    });

    test('nothing is tested without a configured fallback', async () => {
        const window = harness(offWithoutSystemProxy({ manualProxyUrl: undefined }));

        await window.check('focus');

        assert.deepStrictEqual(window.tested, []);
        assertStillOff(window);
    });

    test('nothing is tested while the fallback is disabled', async () => {
        configValues.enableFallback = false;
        const window = harness(offWithoutSystemProxy());
        window.route(fallback, hangTarget);

        await window.check('focus');

        assert.deepStrictEqual(window.tested, []);
        assertStillOff(window);
    });

    test('nothing is tested while connection tests are disabled', async () => {
        configValues.autoTestEnabled = false;
        const window = harness(offWithoutSystemProxy());
        window.route(fallback, hangTarget);

        await window.check('focus');

        assert.deepStrictEqual(window.tested, []);
        assertStillOff(window);
    });
});
