import * as assert from 'assert';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { executeImportProxy } from '../../commands/ImportProxyCommand';
import { CommandContext } from '../../commands/types';
import { ProxyMode, ProxyState, StateCommitResult, stateRevision } from '../../core/types';
import { I18nManager } from '../../i18n/I18nManager';
import { runProxyApplyAttempt } from '../../remediation/ProxyApplyAttempt';
import * as DetectUtils from '../../utils/SystemProxyDetectionUtils';
import * as ConnectionTest from '../../utils/ProxyConnectionTest';
import { createRealStateManager } from '../realProxyStateManager';

suite('ImportProxyCommand Unit Tests', () => {
    let sandbox: sinon.SinonSandbox;
    let i18n: I18nManager;
    let detectStub: sinon.SinonStub;
    let testProxyStub: sinon.SinonStub;
    let showInformationMessageStub: sinon.SinonStub;
    let showWarningMessageStub: sinon.SinonStub;
    let configUpdateStub: sinon.SinonStub;
    let executeCommandStub: sinon.SinonStub;

    setup(() => {
        sandbox = sinon.createSandbox();
        i18n = I18nManager.getInstance();
        // Force English so we can match action strings deterministically
        i18n.initialize('en');

        // The command now consumes the WithSource variant; adapt so the
        // existing string/null-based stubbing below keeps working.
        detectStub = sandbox.stub();
        sandbox.stub(DetectUtils, 'detectSystemProxySettingsWithSource').callsFake(async () => {
            const url = await detectStub();
            if (url && typeof url === 'object') {
                return url;
            }
            return { proxyUrl: url ?? null, source: url ? 'windows' : null };
        });
        testProxyStub = sandbox.stub(ConnectionTest, 'testProxyConnection');
        showInformationMessageStub = sandbox.stub(vscode.window, 'showInformationMessage');
        showWarningMessageStub = sandbox.stub(vscode.window, 'showWarningMessage');

        configUpdateStub = sandbox.stub().resolves();
        sandbox.stub(vscode.workspace, 'getConfiguration').returns({
            get: (_key: string, defaultValue?: unknown) => defaultValue,
            update: configUpdateStub,
            has: () => true,
            inspect: () => undefined
        } as unknown as vscode.WorkspaceConfiguration);

        executeCommandStub = sandbox.stub(vscode.commands, 'executeCommand').resolves();
    });

    teardown(() => {
        sandbox.restore();
    });

    interface Notification {
        type: 'success' | 'warning' | 'error' | 'errorWithDetails';
        key: string;
        params?: Record<string, string>;
        suggestions?: string[];
    }

    interface TestContext {
        ctx: CommandContext;
        getState: () => ProxyState;
        applyCalls: Array<{ url: string; enabled: boolean }>;
        notifications: Notification[];
        counters: { monitoringStarts: number; monitoringStops: number; statusBarUpdates: number };
        statusBarStates: ProxyState[];
    }

    function createContext(
        initialState: ProxyState,
        applyProxySettings?: (url: string, enabled: boolean, state: ProxyState) => Promise<boolean>
    ): TestContext {
        let state: ProxyState = { ...initialState };
        const applyCalls: Array<{ url: string; enabled: boolean }> = [];
        const notifications: Notification[] = [];
        const counters = { monitoringStarts: 0, monitoringStops: 0, statusBarUpdates: 0 };
        const statusBarStates: ProxyState[] = [];

        const ctx: CommandContext = {
            extensionContext: {} as vscode.ExtensionContext,
            getProxyState: async () => state,
            saveProxyState: async (next) => {
                state = { ...next };
            },
            commitProxyState: async (expectedRevision, next) => {
                if ((state.revision ?? 0) !== expectedRevision) {
                    return { kind: 'superseded' as const, current: { ...state } };
                }
                state = { ...next, revision: expectedRevision + 1 };
                return { kind: 'committed' as const, revision: expectedRevision + 1, state: { ...state } };
            },
            publishProxyState: async () => {},
            getActiveProxyUrl: (s) => {
                if (s.mode === ProxyMode.Auto) {
                    return s.autoProxyUrl ?? '';
                }
                if (s.mode === ProxyMode.Manual) {
                    return s.manualProxyUrl ?? '';
                }
                return '';
            },
            getNextMode: (m) => (m === ProxyMode.Manual ? ProxyMode.Auto : ProxyMode.Off),
            applyProxySettings: async (url, enabled) => {
                applyCalls.push({ url, enabled });
                if (applyProxySettings) {
                    return applyProxySettings(url, enabled, state);
                }
                return true;
            },
            updateStatusBar: (next) => {
                counters.statusBarUpdates++;
                statusBarStates.push({ ...next });
            },
            checkAndUpdateSystemProxy: async () => 'completed' as const,
            startSystemProxyMonitoring: async () => {
                counters.monitoringStarts++;
            },
            stopSystemProxyMonitoring: async () => {
                counters.monitoringStops++;
            },
            userNotifier: {
                showSuccess: (key, params) => notifications.push({ type: 'success', key, params }),
                showWarning: (key, params) => notifications.push({ type: 'warning', key, params }),
                showError: (key, suggestions) => notifications.push({ type: 'error', key, suggestions }),
                showErrorWithDetails: async (message, _details, suggestions) => {
                    notifications.push({ type: 'errorWithDetails', key: message, suggestions });
                },
                showProgressNotification: async (_title, task) =>
                    task({ report: () => {} } as vscode.Progress<{ message?: string; increment?: number }>)
            },
            sanitizer: {
                maskPassword: (url) => url.replace(/:([^:@/]+)@/, ':***@')
            }
        };

        return {
            ctx,
            getState: () => state,
            applyCalls,
            notifications,
            counters,
            statusBarStates
        };
    }

    test('no detected proxy + dismissed warning leaves state untouched', async () => {
        detectStub.resolves(null);
        showWarningMessageStub.resolves(undefined);
        const { ctx, getState, applyCalls, notifications } = createContext({ mode: ProxyMode.Off });

        const result = await executeImportProxy(ctx);

        assert.strictEqual(result.success, true);
        assert.strictEqual(getState().mode, ProxyMode.Off);
        assert.strictEqual(getState().autoProxyUrl, undefined);
        assert.deepStrictEqual(applyCalls, []);
        assert.strictEqual(notifications.length, 0);
        sinon.assert.notCalled(executeCommandStub);
        sinon.assert.notCalled(configUpdateStub);
    });

    test('no detected proxy + Configure Manual triggers the configureUrl command', async () => {
        detectStub.resolves(null);
        showWarningMessageStub.resolves(i18n.t('action.configureManual'));
        const { ctx, getState, applyCalls } = createContext({ mode: ProxyMode.Off });

        const result = await executeImportProxy(ctx);

        assert.strictEqual(result.success, true);
        sinon.assert.calledWith(executeCommandStub, 'otak-proxy.configureUrl');
        assert.strictEqual(getState().mode, ProxyMode.Off);
        assert.deepStrictEqual(applyCalls, []);
    });

    test('no detected proxy + Redetect re-invokes detection', async () => {
        detectStub.resolves(null);
        showWarningMessageStub.onFirstCall().resolves(i18n.t('action.redetect'));
        showWarningMessageStub.onSecondCall().resolves(undefined);
        const { ctx, applyCalls } = createContext({ mode: ProxyMode.Off });

        const result = await executeImportProxy(ctx);

        assert.strictEqual(result.success, true);
        sinon.assert.calledTwice(detectStub);
        sinon.assert.calledTwice(showWarningMessageStub);
        sinon.assert.notCalled(executeCommandStub);
        assert.deepStrictEqual(applyCalls, []);
    });

    test('unknown detection says detection failed, not "no system proxy", with the same actions (#108)', async () => {
        detectStub.resolves({ proxyUrl: null, source: null, kind: 'unknown' });
        showWarningMessageStub.resolves(undefined);
        const { ctx, getState, applyCalls } = createContext({ mode: ProxyMode.Off });

        const result = await executeImportProxy(ctx);

        assert.strictEqual(result.success, true);
        sinon.assert.calledOnceWithExactly(
            showWarningMessageStub,
            i18n.t('warning.detectionFailed'),
            i18n.t('action.configureManual'),
            i18n.t('action.redetect')
        );
        assert.strictEqual(getState().mode, ProxyMode.Off);
        assert.deepStrictEqual(applyCalls, []);
    });

    test('unknown detection + Redetect re-invokes detection', async () => {
        detectStub.resolves({ proxyUrl: null, source: null, kind: 'unknown' });
        showWarningMessageStub.onFirstCall().resolves(i18n.t('action.redetect'));
        showWarningMessageStub.onSecondCall().resolves(undefined);
        const { ctx } = createContext({ mode: ProxyMode.Off });

        await executeImportProxy(ctx);

        sinon.assert.calledTwice(detectStub);
        sinon.assert.calledTwice(showWarningMessageStub);
    });

    test('detected proxy + Cancel leaves state untouched', async () => {
        detectStub.resolves('http://detected.example:8080');
        showInformationMessageStub.resolves(i18n.t('action.cancel'));
        const { ctx, getState, applyCalls, notifications } = createContext({ mode: ProxyMode.Off });

        const result = await executeImportProxy(ctx);
        const state = getState();

        assert.strictEqual(result.success, true);
        assert.strictEqual(state.mode, ProxyMode.Off);
        assert.strictEqual(state.autoProxyUrl, undefined);
        assert.strictEqual(state.manualProxyUrl, undefined);
        assert.deepStrictEqual(applyCalls, []);
        assert.strictEqual(notifications.length, 0);
        sinon.assert.notCalled(configUpdateStub);
        sinon.assert.notCalled(testProxyStub);
    });

    test('detected proxy + Use Auto Mode switches state, applies, and starts monitoring', async () => {
        detectStub.resolves('http://detected.example:8080');
        showInformationMessageStub.resolves(i18n.t('action.useAutoMode'));
        const { ctx, getState, applyCalls, notifications, counters, statusBarStates } =
            createContext({ mode: ProxyMode.Off });

        const result = await executeImportProxy(ctx);
        const state = getState();

        assert.strictEqual(result.success, true);
        assert.strictEqual(state.mode, ProxyMode.Auto);
        assert.strictEqual(state.autoProxyUrl, 'http://detected.example:8080');
        assert.strictEqual(state.autoModeOff, false);
        assert.strictEqual(state.proxyReachable, undefined);
        assert.strictEqual(state.systemProxyDetected, true);
        assert.deepStrictEqual(applyCalls, [{ url: 'http://detected.example:8080', enabled: true }]);
        assert.strictEqual(counters.monitoringStarts, 1);
        assert.strictEqual(counters.monitoringStops, 0);
        assert.ok(counters.statusBarUpdates >= 1, 'status bar should be refreshed at least once');
        const success = notifications.find(n => n.type === 'success');
        assert.ok(success, 'expected a success notification');
        assert.strictEqual(success?.key, 'message.switchedToAutoMode');
        assert.ok(!statusBarStates.at(-1)?.lastError);
    });

    test('Use Auto Mode does not paint successful Auto from the pre-apply snapshot when apply is blocked', async () => {
        detectStub.resolves('http://detected.example:8080');
        showInformationMessageStub.resolves(i18n.t('action.useAutoMode'));
        const { ctx, notifications, statusBarStates, counters } = createContext(
            { mode: ProxyMode.Off },
            async (_url, _enabled, state) => {
                state.lastError = 'Proxy settings were not changed because the workspace is untrusted.';
                state.applyBlocked = 'untrustedWorkspace';
                state.targetOutcomes = { git: 'failed', vscode: 'failed', npm: 'failed', terminalEnv: 'failed' };
                return false;
            }
        );

        const result = await executeImportProxy(ctx);

        assert.strictEqual(result.success, true);
        assert.ok(counters.statusBarUpdates >= 1);
        const painted = statusBarStates.at(-1);
        assert.ok(painted, 'status bar must refresh after apply');
        assert.strictEqual(painted?.applyBlocked, 'untrustedWorkspace');
        assert.ok(painted?.lastError?.toLowerCase().includes('untrusted'));
        assert.ok(!notifications.some(n => n.type === 'success'), 'must not toast Auto success when apply is blocked');
    });

    test('detected proxy + Use Auto Mode clears stale Auto OFF state and restarts monitoring', async () => {
        detectStub.resolves('http://detected.example:8080');
        showInformationMessageStub.resolves(i18n.t('action.useAutoMode'));
        const { ctx, getState, applyCalls, counters } = createContext({
            mode: ProxyMode.Auto,
            autoProxyUrl: 'http://old.example:8080',
            autoModeOff: true,
            usingFallbackProxy: true,
            fallbackProxyUrl: 'http://fallback.example:3128',
            proxyReachable: false,
            lastTestResult: {
                success: false,
                proxyUrl: 'http://old.example:8080',
                testUrls: ['https://example.com'],
                errors: [{ url: 'https://example.com', message: 'timeout' }],
                timestamp: 1234
            },
            lastTestTimestamp: 1234
        });

        const result = await executeImportProxy(ctx);
        const state = getState();

        assert.strictEqual(result.success, true);
        assert.strictEqual(state.mode, ProxyMode.Auto);
        assert.strictEqual(state.autoProxyUrl, 'http://detected.example:8080');
        assert.strictEqual(state.autoModeOff, false);
        assert.strictEqual(state.usingFallbackProxy, false);
        assert.strictEqual(state.fallbackProxyUrl, undefined);
        assert.strictEqual(state.proxyReachable, undefined);
        assert.strictEqual(state.lastTestResult, undefined);
        assert.strictEqual(state.lastTestTimestamp, undefined);
        assert.deepStrictEqual(applyCalls, [{ url: 'http://detected.example:8080', enabled: true }]);
        assert.strictEqual(counters.monitoringStops, 1);
        assert.strictEqual(counters.monitoringStarts, 1);
    });

    test('detected proxy + Use Auto Mode with invalid URL surfaces invalidProxyUrlDetected and leaves state untouched', async () => {
        detectStub.resolves('not-a-valid-url');
        showInformationMessageStub.resolves(i18n.t('action.useAutoMode'));
        const { ctx, getState, applyCalls, notifications, counters } = createContext({
            mode: ProxyMode.Off
        });

        const result = await executeImportProxy(ctx);
        const state = getState();

        assert.strictEqual(result.success, true);
        assert.strictEqual(state.mode, ProxyMode.Off);
        assert.strictEqual(state.autoProxyUrl, undefined);
        assert.deepStrictEqual(applyCalls, []);
        assert.strictEqual(counters.monitoringStarts, 0);
        const errorNotif = notifications.find(n => n.type === 'error');
        assert.ok(errorNotif, 'expected an error notification');
        assert.strictEqual(errorNotif?.key, 'error.invalidProxyUrlDetected');
    });

    test('detected proxy + Save as Manual persists state and writes VS Code config', async () => {
        detectStub.resolves('http://detected.example:8080');
        showInformationMessageStub.resolves(i18n.t('action.saveAsManual'));
        const { ctx, getState, applyCalls, notifications, counters } = createContext({
            mode: ProxyMode.Off
        });

        const result = await executeImportProxy(ctx);
        const state = getState();

        assert.strictEqual(result.success, true);
        assert.strictEqual(state.manualProxyUrl, 'http://detected.example:8080');
        // Save-as-Manual should not flip the mode or apply proxy settings directly
        assert.strictEqual(state.mode, ProxyMode.Off);
        assert.deepStrictEqual(applyCalls, []);
        assert.strictEqual(counters.monitoringStarts, 0);
        sinon.assert.calledOnce(configUpdateStub);
        sinon.assert.calledWith(
            configUpdateStub,
            'proxyUrl',
            'http://detected.example:8080',
            vscode.ConfigurationTarget.Global
        );
        const success = notifications.find(n => n.type === 'success');
        assert.strictEqual(success?.key, 'message.savedAsManualProxy');
    });

    test('detected proxy with credentials + Save as Manual writes credential-stripped URL to settings', async () => {
        detectStub.resolves('http://user:secret@proxy.example:8080');
        showInformationMessageStub.resolves(i18n.t('action.saveAsManual'));
        const { ctx, getState } = createContext({ mode: ProxyMode.Off });

        const result = await executeImportProxy(ctx);

        assert.strictEqual(result.success, true);
        sinon.assert.calledOnce(configUpdateStub);
        const [key, value, target] = configUpdateStub.firstCall.args as [string, string, vscode.ConfigurationTarget];
        assert.strictEqual(key, 'proxyUrl');
        assert.strictEqual(target, vscode.ConfigurationTarget.Global);
        assert.ok(!value.includes('secret'), `password must be stripped, got: ${value}`);
        assert.ok(!value.includes('user'), `username must be stripped, got: ${value}`);
        assert.ok(value.includes('proxy.example'), `host must be preserved, got: ${value}`);
        // Internal state keeps the full URL; only the VS Code setting is stripped
        assert.strictEqual(getState().manualProxyUrl, 'http://user:secret@proxy.example:8080');
    });

    test('detected proxy + Save as Manual with invalid URL surfaces invalidProxyUrlDetected and skips config write', async () => {
        detectStub.resolves('not-a-valid-url');
        showInformationMessageStub.resolves(i18n.t('action.saveAsManual'));
        const { ctx, getState, notifications } = createContext({ mode: ProxyMode.Off });

        const result = await executeImportProxy(ctx);

        assert.strictEqual(result.success, true);
        assert.strictEqual(getState().manualProxyUrl, undefined);
        sinon.assert.notCalled(configUpdateStub);
        const errorNotif = notifications.find(n => n.type === 'error');
        assert.strictEqual(errorNotif?.key, 'error.invalidProxyUrlDetected');
    });

    test('detected proxy + Test First (success) + Use Auto Mode completes Auto switch', async () => {
        detectStub.resolves('http://detected.example:8080');
        testProxyStub.resolves({
            success: true,
            testUrls: ['https://example.com'],
            errors: [],
            proxyUrl: 'http://detected.example:8080',
            timestamp: Date.now()
        });
        showInformationMessageStub.onFirstCall().resolves(i18n.t('action.testFirst'));
        showInformationMessageStub.onSecondCall().resolves(i18n.t('action.useAutoMode'));
        const { ctx, getState, applyCalls, notifications, counters } = createContext({
            mode: ProxyMode.Off
        });

        const result = await executeImportProxy(ctx);
        const state = getState();

        assert.strictEqual(result.success, true);
        assert.strictEqual(state.mode, ProxyMode.Auto);
        assert.strictEqual(state.autoProxyUrl, 'http://detected.example:8080');
        assert.deepStrictEqual(applyCalls, [{ url: 'http://detected.example:8080', enabled: true }]);
        assert.strictEqual(counters.monitoringStarts, 1);
        sinon.assert.calledOnce(testProxyStub);
        const success = notifications.find(n => n.type === 'success');
        assert.strictEqual(success?.key, 'message.switchedToAutoMode');
    });

    test('detected proxy + Test First (success) + Cancel does not change state', async () => {
        detectStub.resolves('http://detected.example:8080');
        testProxyStub.resolves({
            success: true,
            testUrls: ['https://example.com'],
            errors: [],
            proxyUrl: 'http://detected.example:8080',
            timestamp: Date.now()
        });
        showInformationMessageStub.onFirstCall().resolves(i18n.t('action.testFirst'));
        showInformationMessageStub.onSecondCall().resolves(i18n.t('action.cancel'));
        const { ctx, getState, applyCalls, counters } = createContext({ mode: ProxyMode.Off });

        const result = await executeImportProxy(ctx);
        const state = getState();

        assert.strictEqual(result.success, true);
        assert.strictEqual(state.mode, ProxyMode.Off);
        assert.strictEqual(state.autoProxyUrl, undefined);
        assert.strictEqual(state.manualProxyUrl, undefined);
        assert.deepStrictEqual(applyCalls, []);
        assert.strictEqual(counters.monitoringStarts, 0);
        sinon.assert.calledOnce(testProxyStub);
        sinon.assert.notCalled(configUpdateStub);
    });

    test('detected proxy + Test First (failure) surfaces showErrorWithDetails and skips state change', async () => {
        detectStub.resolves('http://detected.example:8080');
        testProxyStub.resolves({
            success: false,
            testUrls: ['https://example.com'],
            errors: [{ url: 'https://example.com', message: 'timeout' }],
            proxyUrl: 'http://detected.example:8080',
            timestamp: Date.now()
        });
        showInformationMessageStub.resolves(i18n.t('action.testFirst'));
        const { ctx, getState, applyCalls, notifications, counters } = createContext({
            mode: ProxyMode.Off
        });

        const result = await executeImportProxy(ctx);

        assert.strictEqual(result.success, true);
        assert.strictEqual(getState().mode, ProxyMode.Off);
        assert.deepStrictEqual(applyCalls, []);
        assert.strictEqual(counters.monitoringStarts, 0);
        const detailed = notifications.find(n => n.type === 'errorWithDetails');
        assert.ok(detailed, 'expected errorWithDetails notification');
        assert.strictEqual(detailed?.key, 'error.proxyDoesNotWork');
        sinon.assert.calledOnce(testProxyStub);
    });

    test('detected proxy with credentials shows masked URL in prompt (sanitizer is applied)', async () => {
        detectStub.resolves('http://user:secret@proxy.example:8080');
        showInformationMessageStub.resolves(i18n.t('action.cancel'));
        const { ctx } = createContext({ mode: ProxyMode.Off });

        await executeImportProxy(ctx);

        sinon.assert.calledOnce(showInformationMessageStub);
        const promptText = showInformationMessageStub.firstCall.args[0] as string;
        assert.ok(!promptText.includes('secret'), `password must not appear in prompt, got: ${promptText}`);
        assert.ok(promptText.includes(':***@'), `expected masked marker in prompt, got: ${promptText}`);
    });

    test('detectSystemProxySettings throwing yields failure and reports importProxyFailed', async () => {
        detectStub.rejects(new Error('boom'));
        const { ctx, getState, notifications } = createContext({ mode: ProxyMode.Off });

        const result = await executeImportProxy(ctx);

        assert.strictEqual(result.success, false);
        assert.ok(result.error, 'expected an error to be returned');
        assert.strictEqual(result.error?.message, 'boom');
        assert.strictEqual(getState().mode, ProxyMode.Off);
        const errorNotif = notifications.find(n => n.type === 'error');
        assert.ok(errorNotif, 'expected an error notification');
        assert.strictEqual(errorNotif?.key, 'error.importProxyFailed');
    });

    suite('state committed while a prompt is open (#135)', () => {
        interface RealHarness extends TestContext {
            published: ProxyState[];
            /** Another writer's commit: a toggle, a sync delivery, a test result. */
            commitFromAnotherWriter: (change: (current: ProxyState) => ProxyState) => Promise<void>;
            readState: () => Promise<ProxyState>;
        }

        /**
         * The command layer over a real ProxyStateManager. saveProxyState
         * saves and publishes the snapshot it is given, like the production
         * wiring in extension.ts; commitProxyState is the revision-checked
         * write the fix goes through.
         */
        async function realContext(initial: ProxyState): Promise<RealHarness> {
            const { manager } = createRealStateManager();
            await manager.saveState(initial);
            const harness = createContext(initial);
            const published: ProxyState[] = [];
            harness.ctx.getProxyState = () => manager.getState();
            harness.ctx.saveProxyState = async (state) => {
                await manager.saveState(state);
                published.push({ ...state });
            };
            harness.ctx.commitProxyState = (expected, next) => manager.commitState(expected, next);
            harness.ctx.publishProxyState = async (state) => {
                published.push({ ...state });
            };
            return {
                ...harness,
                published,
                readState: () => manager.getState(),
                commitFromAnotherWriter: async (change) => {
                    const current = await manager.getState();
                    const result = await manager.commitState(stateRevision(current), change({ ...current }));
                    assert.strictEqual(result.kind, 'committed', 'the other writer must land its commit');
                }
            };
        }

        test('Save as Manual keeps a toggle to Off that landed while the notification was open', async () => {
            detectStub.resolves('http://detected.example:8080');
            const h = await realContext({
                mode: ProxyMode.Auto,
                autoProxyUrl: 'http://detected.example:8080',
                autoModeOff: false
            });
            showInformationMessageStub.callsFake(async () => {
                await h.commitFromAnotherWriter(current => ({ ...current, mode: ProxyMode.Off }));
                return i18n.t('action.saveAsManual');
            });

            const result = await executeImportProxy(h.ctx);
            const after = await h.readState();

            assert.strictEqual(result.success, true);
            assert.strictEqual(after.mode, ProxyMode.Off, 'the toggle must not be rolled back to the pre-prompt mode');
            assert.strictEqual(after.manualProxyUrl, 'http://detected.example:8080');
            assert.deepStrictEqual(h.applyCalls, [], 'saving a manual URL applies nothing');
            assert.strictEqual(h.counters.monitoringStarts, 0);
            assert.ok(h.published.length > 0, 'the saved URL still reaches the other windows');
            assert.ok(
                h.published.every(state => state.mode === ProxyMode.Off),
                `no window may be told Auto, published modes: ${h.published.map(state => state.mode)}`
            );
            assert.strictEqual(h.statusBarStates.at(-1)?.mode, ProxyMode.Off, 'the status bar shows the real mode');
        });

        test('Save as Manual keeps the fields another writer committed while the notification was open', async () => {
            detectStub.resolves('http://detected.example:8080');
            const h = await realContext({ mode: ProxyMode.Auto, autoProxyUrl: 'http://old.example:8080' });
            showInformationMessageStub.callsFake(async () => {
                await h.commitFromAnotherWriter(current => ({
                    ...current,
                    autoProxyUrl: 'http://delivered.example:9090',
                    proxyReachable: false,
                    lastTestTimestamp: 4242
                }));
                return i18n.t('action.saveAsManual');
            });

            await executeImportProxy(h.ctx);
            const after = await h.readState();

            assert.strictEqual(after.manualProxyUrl, 'http://detected.example:8080');
            assert.strictEqual(after.autoProxyUrl, 'http://delivered.example:9090');
            assert.strictEqual(after.proxyReachable, false);
            assert.strictEqual(after.lastTestTimestamp, 4242);
        });

        test('Save as Manual does not publish a state whose apply has not finished', async () => {
            detectStub.resolves('http://detected.example:8080');
            const h = await realContext({ mode: ProxyMode.Auto, autoProxyUrl: 'http://detected.example:8080' });
            showInformationMessageStub.callsFake(async () => {
                // A toggle committed Off and is still applying it: its owner publishes
                // once the apply finished, from a re-read that includes this save.
                await h.commitFromAnotherWriter(current => ({
                    ...current,
                    mode: ProxyMode.Off,
                    convergencePending: true
                }));
                return i18n.t('action.saveAsManual');
            });

            await executeImportProxy(h.ctx);
            const after = await h.readState();

            assert.strictEqual(after.manualProxyUrl, 'http://detected.example:8080');
            assert.strictEqual(after.convergencePending, true, 'the pending flag belongs to the toggle');
            assert.deepStrictEqual(h.published, []);
        });

        test('Use Auto Mode keeps the manual URL another writer committed while the notification was open', async () => {
            detectStub.resolves('http://detected.example:8080');
            const h = await realContext({ mode: ProxyMode.Off });
            showInformationMessageStub.callsFake(async () => {
                await h.commitFromAnotherWriter(current => ({
                    ...current,
                    manualProxyUrl: 'http://manual.example:3128'
                }));
                return i18n.t('action.useAutoMode');
            });

            const result = await executeImportProxy(h.ctx);
            const after = await h.readState();

            assert.strictEqual(result.success, true);
            assert.strictEqual(after.manualProxyUrl, 'http://manual.example:3128',
                'the pre-prompt snapshot must not erase a later commit');
            assert.strictEqual(after.mode, ProxyMode.Auto);
            assert.strictEqual(after.autoProxyUrl, 'http://detected.example:8080');
            assert.deepStrictEqual(h.applyCalls, [{ url: 'http://detected.example:8080', enabled: true }]);
        });

        test('Use Auto Mode is the user\'s explicit choice: it wins over a toggle to Off made while the notification was open', async () => {
            detectStub.resolves('http://detected.example:8080');
            const h = await realContext({ mode: ProxyMode.Auto, autoProxyUrl: 'http://old.example:8080' });
            showInformationMessageStub.callsFake(async () => {
                await h.commitFromAnotherWriter(current => ({ ...current, mode: ProxyMode.Off }));
                return i18n.t('action.useAutoMode');
            });

            await executeImportProxy(h.ctx);
            const after = await h.readState();

            assert.strictEqual(after.mode, ProxyMode.Auto);
            assert.strictEqual(after.autoProxyUrl, 'http://detected.example:8080');
            assert.deepStrictEqual(h.applyCalls, [{ url: 'http://detected.example:8080', enabled: true }]);
            assert.strictEqual(h.counters.monitoringStarts, 1);
            assert.strictEqual(h.counters.monitoringStops, 0, 'it was Off when committed: nothing to stop');
        });

        test('Use Auto Mode publishes the committed state only after its apply finishes (#135)', async () => {
            detectStub.resolves('http://detected.example:8080');
            const h = await realContext({ mode: ProxyMode.Off });
            showInformationMessageStub.resolves(i18n.t('action.useAutoMode'));
            let publishedBeforeApply: ProxyState[] = [];
            h.ctx.applyProxySettings = async (url, enabled) => {
                h.applyCalls.push({ url, enabled });
                publishedBeforeApply = [...h.published];
                // The real applier records per-target results on the stored
                // state; a failed target shows up as lastError plus its flag.
                await h.commitFromAnotherWriter(current => ({
                    ...current,
                    gitConfigured: false,
                    lastError: 'git config failed'
                }));
                return false;
            };

            await executeImportProxy(h.ctx);
            const after = await h.readState();

            assert.deepStrictEqual(publishedBeforeApply, [],
                'peers must not see a converged state before its apply finished');
            assert.strictEqual(h.published.length, 1, 'only the post-apply state is published');
            assert.strictEqual(h.published[0].mode, ProxyMode.Auto);
            assert.strictEqual(h.published[0].convergencePending, false,
                'the pending flag is cleared before the publish');
            assert.strictEqual(h.published[0].lastError, 'git config failed',
                'the publish carries the failure the apply recorded');
            assert.strictEqual(after.convergencePending, false);
        });

        test('Use Auto Mode applies the credentials stored for the detected address and converges (#180)', async () => {
            detectStub.resolves('http://detected.example:8080');
            const h = await realContext({
                mode: ProxyMode.Off,
                manualProxyUrl: 'http://alice:s3cret@detected.example:8080'
            });
            showInformationMessageStub.resolves(i18n.t('action.useAutoMode'));
            h.ctx.applyProxySettings = async (url, enabled) => (await runProxyApplyAttempt(
                { getState: h.ctx.getProxyState, saveState: h.ctx.saveProxyState, commitState: h.ctx.commitProxyState },
                async (writtenUrl, shouldEnable) => {
                    h.applyCalls.push({ url: writtenUrl, enabled: shouldEnable });
                    return {
                        success: true,
                        enabled: shouldEnable,
                        proxyUrl: writtenUrl,
                        results: { gitSuccess: true, vscodeSuccess: true, npmSuccess: true, terminalEnvSuccess: true },
                        errors: []
                    };
                },
                undefined, url, enabled, 'manual'
            )).success;

            await executeImportProxy(h.ctx);
            const after = await h.readState();

            assert.deepStrictEqual(h.applyCalls, [{ url: 'http://alice:s3cret@detected.example:8080', enabled: true }]);
            assert.strictEqual(after.lastError, undefined);
            assert.strictEqual(after.convergencePending, false);
            assert.strictEqual(h.published.length, 1, 'the applied state reaches the other windows');
            assert.ok(!JSON.stringify(h.notifications).includes('s3cret'));
        });

        test('a save that loses every compare-and-set race reports failure and writes no setting', async () => {
            detectStub.resolves('http://detected.example:8080');
            showInformationMessageStub.resolves(i18n.t('action.saveAsManual'));
            const { ctx, getState, counters, notifications } = createContext({ mode: ProxyMode.Off });
            let commitAttempts = 0;
            ctx.commitProxyState = async (): Promise<StateCommitResult> => {
                commitAttempts++;
                return { kind: 'superseded', current: { ...getState() } };
            };

            const result = await executeImportProxy(ctx);

            assert.strictEqual(result.success, false);
            assert.ok(commitAttempts >= 1 && commitAttempts <= 3, `bounded attempts, got ${commitAttempts}`);
            assert.strictEqual(getState().manualProxyUrl, undefined, 'nothing was stored');
            sinon.assert.notCalled(configUpdateStub);
            assert.strictEqual(counters.statusBarUpdates, 0);
            const errorNotif = notifications.find(n => n.type === 'error');
            assert.strictEqual(errorNotif?.key, 'error.importProxyFailed');
        });
    });
});
