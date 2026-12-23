/**
 * Auto: OFF and the manual fallback, end to end.
 *
 * #152: Auto: OFF with no system proxy is retested in the background, and Auto
 * returns on the manual fallback once the fallback takes the connection,
 * without a toggle.
 * #158: every other path that looks for the fallback (startup, startup with a
 * PAC/WPAD, the monitor reporting the system proxy gone) leaves Auto: OFF on
 * the same proof, and on nothing less.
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
import type { ProxyDetectionWithSource } from '../../config/SystemProxyDetector';
import { ExtensionInitializer } from '../../core/ExtensionInitializer';
import { InitializerContext } from '../../core/ExtensionInitializerTypes';
import { ProxyMode, ProxyState } from '../../core/types';
import { ProxyChangeLogger } from '../../monitoring/ProxyChangeLogger';
import { testProxyConnectionParallel } from '../../utils/ProxyConnectionTest';
import { TestResult } from '../../utils/ProxyUtils';
import * as DetectUtils from '../../utils/SystemProxyDetectionUtils';
import { InputSanitizer } from '../../validation/InputSanitizer';

suite('Auto: OFF and the manual fallback end to end (#152, #158)', function() {
    this.timeout(15000);

    const fallback = 'http://fallback.example.com:3128';
    const removedProxy = 'http://removed.example.com:8080';
    const testTimeoutMs = 500;
    const dnsTarget = 'http://no-such-host.invalid:8080';
    const noSystemProxy: ProxyDetectionWithSource = { proxyUrl: null, source: null, kind: 'direct', capability: 'supported' };
    const pacDetection: ProxyDetectionWithSource = { proxyUrl: null, source: 'windows', kind: 'pac', capability: 'unsupported' };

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

    /** One extension window with a controlled detector and real loopback probes. */
    function harness(initial: ProxyState, detection = noSystemProxy) {
        const startupDetection = sandbox.stub(DetectUtils, 'detectSystemProxySettingsWithSource').resolves(noSystemProxy);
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
                detectSystemProxyWithSource: async () => detection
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
            monitor,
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
            },
            /** The startup check: the OS reports `detection`, and Auto resolves it. */
            async startup(detection: ProxyDetectionWithSource = noSystemProxy): Promise<void> {
                startupDetection.resolves(detection);
                await window.checkAndUpdateSystemProxy();
            },
            /** The monitor reporting that the system proxy it knew is gone. */
            async systemProxyGone(): Promise<void> {
                monitor.emit('proxyChanged', { proxyUrl: null, source: null, timestamp: Date.now(), success: true });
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
        assert.strictEqual(window.state().lastTestResult?.failureKind, 'authRequired');
        assert.strictEqual(window.state().proxyReachable, true);
        assert.ok(window.state().lastTestTimestamp);
    });

    for (const kind of ['pac', 'wpad'] as const) {
        test(`${kind} keeps retesting a refused fallback and announces recovery only after proof (#176)`, async () => {
            const detection = { ...pacDetection, kind };
            const window = harness(offWithoutSystemProxy({
                lastDetectionKind: kind, lastDetectionCapability: 'unsupported', lastTestTimestamp: Date.now()
            }), detection);
            const completedAt = window.state().lastTestTimestamp!;
            await initializer!.startSystemProxyMonitoring({ url: fallback, startedAt: completedAt, completedAt });
            window.route(fallback, refusedTarget);
            await window.check('polling');
            assert.deepStrictEqual(window.tested, [], 'the first poll is not yet due');
            await window.check('focus');
            assert.deepStrictEqual(window.tested, [fallback]);
            assertStillOff(window);
            assert.ok(window.monitor.getState().nextConnectionTestAt);
            window.route(fallback, dnsTarget);
            await window.check('focus');
            assertStillOff(window);
            assert.deepStrictEqual(window.notices, []);
            window.route(fallback, authTarget);
            await window.check('focus');
            assert.strictEqual(window.monitor.getState().nextConnectionTestAt, undefined, 'recovery ends the wait');
            await window.check('focus');
            assert.deepStrictEqual(window.tested, [fallback, fallback, fallback]);
            assert.deepStrictEqual(window.notices, ['fallback.ignoringAutoConfig']);
            assert.deepStrictEqual(enables(window.applies).map(apply => apply.url), [fallback]);
            assertNoEnableUnderAutoOff(window.applies);
            assert.strictEqual(window.state().lastDetectionKind, kind);
            assert.strictEqual(window.state().usingFallbackProxy, true);
        });
    }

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

    // #158: the paths that look for the fallback without the background retest.
    // Auto: OFF was entered because an endpoint did not answer, so each of them
    // leaves it on proof that the fallback answers, and on nothing less.

    /** Auto: OFF after the system proxy of the other network did not answer; no system proxy here. */
    const offAfterSystemProxy = (): ProxyState => offWithoutSystemProxy({
        autoProxyUrl: removedProxy,
        proxyReachable: false,
        lastDetectionKind: 'singleProxy',
        lastDetectionSource: 'windows'
    });

    test('a PAC at startup allows recovery even when the removed system URL is remembered (#176)', async () => {
        const window = harness(offAfterSystemProxy(), pacDetection);
        window.route(fallback, refusedTarget);
        await window.startup(pacDetection);
        assert.strictEqual(window.state().autoModeOff, true);
        assert.deepStrictEqual(enables(window.applies), []);
        window.route(fallback, authTarget);
        await window.check('focus');
        assert.deepStrictEqual(window.tested, [fallback, fallback]);
        assert.deepStrictEqual(enables(window.applies).map(apply => apply.url), [fallback]);
        assert.strictEqual(window.state().lastDetectionKind, 'pac');
        assert.strictEqual(window.notices.at(-1), 'fallback.ignoringAutoConfig');
    });
    /** A system proxy in use that nothing has judged unreachable. */
    const onWithSystemProxy = (): ProxyState => ({
        mode: ProxyMode.Auto,
        autoModeOff: false,
        autoProxyUrl: removedProxy,
        lastDetectionKind: 'singleProxy',
        lastDetectionSource: 'windows',
        manualProxyUrl: fallback,
        usingFallbackProxy: false
    });
    /** The notices that announce a fallback taking over. The PAC one names what was ignored (#65). */
    const fallbackNotices = (window: ReturnType<typeof harness>) =>
        window.notices.filter(key => key === 'fallback.usingManualProxy' || key === 'fallback.ignoringAutoConfig');
    const assertOffWithNothingEnabled = (window: ReturnType<typeof harness>) => {
        assert.strictEqual(window.state().autoModeOff, true, 'Auto: OFF is not left');
        assert.strictEqual(window.state().usingFallbackProxy, false);
        assert.strictEqual(window.state().fallbackProxyUrl, undefined);
        assert.notStrictEqual(window.state().autoProxyUrl, fallback);
        assert.deepStrictEqual(enables(window.applies), [], 'nothing is enabled under Auto: OFF');
        assert.deepStrictEqual(fallbackNotices(window), [], 'the fallback is not announced');
    };
    const assertOnFallback = (window: ReturnType<typeof harness>, announcedBy: string) => {
        assertNoEnableUnderAutoOff(window.applies);
        assert.deepStrictEqual(enables(window.applies).map(apply => apply.url), [fallback]);
        assert.strictEqual(window.state().autoModeOff, false);
        assert.strictEqual(window.state().autoProxyUrl, fallback);
        assert.strictEqual(window.state().usingFallbackProxy, true);
        assert.strictEqual(window.state().fallbackProxyUrl, fallback);
        assert.deepStrictEqual(fallbackNotices(window), [announcedBy], 'the fallback is announced once, by the notice for this path');
    };

    // Every path ends in the same state; they differ in what the user is told:
    // an unsupported PAC/WPAD is named in the notice, the other two paths say
    // the system proxy is gone.
    const paths: Array<[string, string, (window: ReturnType<typeof harness>) => Promise<void>]> = [
        ['startup without a system proxy', 'fallback.usingManualProxy', window => window.startup()],
        ['startup with an unsupported PAC', 'fallback.ignoringAutoConfig', window => window.startup(pacDetection)],
        ['the monitor reporting the system proxy gone', 'fallback.usingManualProxy', window => window.systemProxyGone()]
    ];

    for (const [pathName, announcedBy, run] of paths) {
        suite(pathName, () => {
            test('from Auto: OFF, a DNS failure proves nothing: Auto stays OFF and nothing is written to any target (#158)', async () => {
                const window = harness(offAfterSystemProxy());
                window.route(fallback, dnsTarget);

                await run(window);

                assert.deepStrictEqual(window.tested, [fallback]);
                assertOffWithNothingEnabled(window);
            });

            test('from Auto: OFF, a refused fallback keeps Auto: OFF', async () => {
                const window = harness(offAfterSystemProxy());
                window.route(fallback, refusedTarget);

                await run(window);

                assert.deepStrictEqual(window.tested, [fallback]);
                assertOffWithNothingEnabled(window);
            });

            test('from Auto: OFF, a fallback that takes the TCP connection is proof: Auto returns on it', async () => {
                const window = harness(offAfterSystemProxy());
                window.route(fallback, hangTarget);

                await run(window);

                assert.deepStrictEqual(window.tested, [fallback]);
                assertOnFallback(window, announcedBy);
            });

            test('outside Auto: OFF, a DNS failure still lets the fallback take over (#67)', async () => {
                const window = harness(onWithSystemProxy());
                window.route(fallback, dnsTarget);

                await run(window);

                assert.deepStrictEqual(window.tested, [fallback]);
                assertOnFallback(window, announcedBy);
            });

            test('a toggle during the test wins: the fallback that answered is not applied', async () => {
                const window = harness(offAfterSystemProxy());
                window.route(fallback, hangTarget);
                window.duringNextTest(() => window.write(current => ({ ...current, mode: ProxyMode.Off })));

                await run(window);

                assert.strictEqual(window.state().mode, ProxyMode.Off);
                assert.strictEqual(window.state().usingFallbackProxy, false);
                assert.deepStrictEqual(enables(window.applies), []);
                assert.deepStrictEqual(fallbackNotices(window), []);
            });
        });
    }
});
