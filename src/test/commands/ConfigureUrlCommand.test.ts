import * as assert from 'assert';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { executeConfigureUrl, showInvalidProxyUrl } from '../../commands/ConfigureUrlCommand';
import { InputSanitizer } from '../../validation/InputSanitizer';
import { CommandContext } from '../../commands/types';
import { ProxyMode, ProxyState, StateCommitResult, stateRevision } from '../../core/types';
import { ProxyStateManager } from '../../core/ProxyStateManager';
import { getCredentialKeyForPublicUrl } from '../../security/ProxyCredentialStore';
import { createRealStateManager } from '../realProxyStateManager';
import { I18nManager } from '../../i18n/I18nManager';
import { Logger } from '../../utils/Logger';

suite('ConfigureUrlCommand Unit Tests', () => {
    let sandbox: sinon.SinonSandbox;
    let i18n: I18nManager;
    let showInputBoxStub: sinon.SinonStub;
    let configUpdateStub: sinon.SinonStub;
    let getConfigurationStub: sinon.SinonStub;

    setup(() => {
        sandbox = sinon.createSandbox();
        i18n = I18nManager.getInstance();
        // Force English so any prompt/notification strings are deterministic
        i18n.initialize('en');

        showInputBoxStub = sandbox.stub(vscode.window, 'showInputBox');
        // The Toggle-side stubs of showWarningMessage are unnecessary here, but other
        // suites may have left vscode.window without these stubs; we don't need them.

        configUpdateStub = sandbox.stub().resolves();
        getConfigurationStub = sandbox.stub(vscode.workspace, 'getConfiguration').returns({
            get: (_key: string, defaultValue?: unknown) => defaultValue,
            update: configUpdateStub,
            has: () => true,
            inspect: () => undefined
        } as unknown as vscode.WorkspaceConfiguration);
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

    interface TestHarness {
        ctx: CommandContext;
        getState: () => ProxyState;
        applyCalls: Array<{ url: string; enabled: boolean }>;
        notifications: Notification[];
        counters: { statusBarUpdates: number; saveStateCalls: number; commitStateCalls: number };
    }

    function createContext(initialState: ProxyState, overrides?: Partial<CommandContext>): TestHarness {
        let state: ProxyState = { ...initialState };
        const applyCalls: Array<{ url: string; enabled: boolean }> = [];
        const notifications: Notification[] = [];
        const counters = { statusBarUpdates: 0, saveStateCalls: 0, commitStateCalls: 0 };

        const ctx: CommandContext = {
            extensionContext: {} as vscode.ExtensionContext,
            getProxyState: async () => state,
            saveProxyState: async (next) => {
                counters.saveStateCalls++;
                state = { ...next };
            },
            commitProxyState: async (expectedRevision, next) => {
                counters.commitStateCalls++;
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
                return true;
            },
            updateStatusBar: () => {
                counters.statusBarUpdates++;
            },
            checkAndUpdateSystemProxy: async () => 'completed' as const,
            startSystemProxyMonitoring: async () => {},
            stopSystemProxyMonitoring: async () => {},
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
            },
            ...overrides
        };

        return { ctx, getState: () => state, applyCalls, notifications, counters };
    }

    test('user cancels input box: returns success and leaves state, apply, and config untouched', async () => {
        showInputBoxStub.resolves(undefined);
        const { ctx, getState, applyCalls, notifications, counters } = createContext({
            mode: ProxyMode.Manual,
            manualProxyUrl: 'http://existing.example:8080'
        });

        const result = await executeConfigureUrl(ctx);
        const state = getState();

        assert.strictEqual(result.success, true);
        assert.strictEqual(state.mode, ProxyMode.Manual);
        assert.strictEqual(state.manualProxyUrl, 'http://existing.example:8080');
        assert.deepStrictEqual(applyCalls, []);
        assert.strictEqual(counters.saveStateCalls, 0);
        assert.strictEqual(counters.statusBarUpdates, 0);
        assert.strictEqual(notifications.length, 0);
        sinon.assert.notCalled(configUpdateStub);
    });

    test('initial prompt is pre-filled with the existing manualProxyUrl', async () => {
        showInputBoxStub.resolves(undefined);
        const { ctx } = createContext({
            mode: ProxyMode.Manual,
            manualProxyUrl: 'http://existing.example:8080'
        });

        await executeConfigureUrl(ctx);

        sinon.assert.calledOnce(showInputBoxStub);
        const options = showInputBoxStub.firstCall.args[0] as vscode.InputBoxOptions;
        assert.strictEqual(options.value, 'http://existing.example:8080');
    });

    test('initial prompt is pre-filled with empty string when no manualProxyUrl is set', async () => {
        showInputBoxStub.resolves(undefined);
        const { ctx } = createContext({ mode: ProxyMode.Off });

        await executeConfigureUrl(ctx);

        const options = showInputBoxStub.firstCall.args[0] as vscode.InputBoxOptions;
        assert.strictEqual(options.value, '');
    });

    test('invalid URL: shows error-with-details, leaves manualProxyUrl, no apply, no config update', async () => {
        showInputBoxStub.resolves('not-a-valid-url');
        const { ctx, getState, applyCalls, notifications, counters } = createContext({
            mode: ProxyMode.Manual,
            manualProxyUrl: 'http://prior.example:8080'
        });

        const result = await executeConfigureUrl(ctx);
        const state = getState();

        assert.strictEqual(result.success, false);
        assert.strictEqual(state.manualProxyUrl, 'http://prior.example:8080');
        assert.strictEqual(state.mode, ProxyMode.Manual);
        assert.deepStrictEqual(applyCalls, []);
        assert.strictEqual(counters.saveStateCalls, 0);
        assert.strictEqual(counters.statusBarUpdates, 0);
        sinon.assert.notCalled(configUpdateStub);
        const detailed = notifications.find(n => n.type === 'errorWithDetails');
        assert.ok(detailed, 'expected an errorWithDetails notification for the invalid URL');
        assert.strictEqual(detailed?.key, 'error.invalidProxyUrl');
    });

    test('valid URL + Off mode: saves URL to state and config but does not apply or touch status bar', async () => {
        showInputBoxStub.resolves('http://new.example:3128');
        const { ctx, getState, applyCalls, counters } = createContext({ mode: ProxyMode.Off });

        const result = await executeConfigureUrl(ctx);
        const state = getState();

        assert.strictEqual(result.success, true);
        assert.strictEqual(state.mode, ProxyMode.Off);
        assert.strictEqual(state.manualProxyUrl, 'http://new.example:3128');
        assert.deepStrictEqual(applyCalls, []);
        assert.strictEqual(counters.statusBarUpdates, 0);
        sinon.assert.calledWith(getConfigurationStub, 'otakProxy');
        sinon.assert.calledOnce(configUpdateStub);
        sinon.assert.calledWith(
            configUpdateStub,
            'proxyUrl',
            'http://new.example:3128',
            vscode.ConfigurationTarget.Global
        );
    });

    test('valid URL + Auto mode: saves URL to state and config but does not apply or change mode', async () => {
        showInputBoxStub.resolves('http://new.example:3128');
        const { ctx, getState, applyCalls, counters } = createContext({
            mode: ProxyMode.Auto,
            autoProxyUrl: 'http://detected.example:8080'
        });

        const result = await executeConfigureUrl(ctx);
        const state = getState();

        assert.strictEqual(result.success, true);
        assert.strictEqual(state.mode, ProxyMode.Auto);
        assert.strictEqual(state.manualProxyUrl, 'http://new.example:3128');
        // Auto-mode auto proxy is untouched
        assert.strictEqual(state.autoProxyUrl, 'http://detected.example:8080');
        assert.deepStrictEqual(applyCalls, []);
        assert.strictEqual(counters.statusBarUpdates, 0);
        sinon.assert.calledOnce(configUpdateStub);
    });

    test('valid URL + Manual mode: saves URL, applies inline with enabled=true, refreshes status bar', async () => {
        showInputBoxStub.resolves('http://new.example:3128');
        const { ctx, getState, applyCalls, counters } = createContext({
            mode: ProxyMode.Manual,
            manualProxyUrl: 'http://old.example:8080'
        });

        const result = await executeConfigureUrl(ctx);
        const state = getState();

        assert.strictEqual(result.success, true);
        assert.strictEqual(state.mode, ProxyMode.Manual);
        assert.strictEqual(state.manualProxyUrl, 'http://new.example:3128');
        assert.deepStrictEqual(applyCalls, [{ url: 'http://new.example:3128', enabled: true }]);
        assert.ok(counters.statusBarUpdates >= 1, 'expected status bar to refresh after manual apply');
        sinon.assert.calledOnce(configUpdateStub);
        sinon.assert.calledWith(
            configUpdateStub,
            'proxyUrl',
            'http://new.example:3128',
            vscode.ConfigurationTarget.Global
        );
    });

    test('empty input + Manual mode: drops mode to Off, applies disable, refreshes status bar', async () => {
        showInputBoxStub.resolves('');
        const { ctx, getState, applyCalls, counters } = createContext({
            mode: ProxyMode.Manual,
            manualProxyUrl: 'http://old.example:8080'
        });

        const result = await executeConfigureUrl(ctx);
        const state = getState();

        assert.strictEqual(result.success, true);
        assert.strictEqual(state.mode, ProxyMode.Off);
        // The save flow records the empty string as the current manual URL
        assert.strictEqual(state.manualProxyUrl, '');
        assert.deepStrictEqual(applyCalls, [{ url: '', enabled: false }]);
        assert.ok(counters.statusBarUpdates >= 1, 'expected status bar refresh after clearing manual proxy');
        // Two revision-checked commits: the decision commit stores the empty
        // URL and the drop to Off with convergencePending, and the post-apply
        // clear commits the flag release. The whole-snapshot saveProxyState
        // is gone (#135).
        assert.strictEqual(counters.commitStateCalls, 2);
        assert.strictEqual(counters.saveStateCalls, 0);
        sinon.assert.calledOnce(configUpdateStub);
        sinon.assert.calledWith(
            configUpdateStub,
            'proxyUrl',
            '',
            vscode.ConfigurationTarget.Global
        );
    });

    test('empty input + Off mode: saves empty URL but does not change mode, apply, or status bar', async () => {
        showInputBoxStub.resolves('');
        const { ctx, getState, applyCalls, counters } = createContext({
            mode: ProxyMode.Off,
            manualProxyUrl: 'http://prior.example:8080'
        });

        const result = await executeConfigureUrl(ctx);
        const state = getState();

        assert.strictEqual(result.success, true);
        assert.strictEqual(state.mode, ProxyMode.Off);
        assert.strictEqual(state.manualProxyUrl, '');
        assert.deepStrictEqual(applyCalls, []);
        assert.strictEqual(counters.statusBarUpdates, 0);
        assert.strictEqual(counters.commitStateCalls, 1);
        assert.strictEqual(counters.saveStateCalls, 0);
        sinon.assert.calledOnce(configUpdateStub);
    });

    test('valid URL with credentials: VS Code config receives credential-stripped value while state keeps full URL', async () => {
        showInputBoxStub.resolves('http://user:secret@proxy.example:8080');
        const { ctx, getState } = createContext({ mode: ProxyMode.Off });

        const result = await executeConfigureUrl(ctx);
        const state = getState();

        assert.strictEqual(result.success, true);
        // Internal state retains the full URL (including credentials)
        assert.strictEqual(state.manualProxyUrl, 'http://user:secret@proxy.example:8080');

        sinon.assert.calledOnce(configUpdateStub);
        const [key, value, target] = configUpdateStub.firstCall.args as [string, string, vscode.ConfigurationTarget];
        assert.strictEqual(key, 'proxyUrl');
        assert.strictEqual(target, vscode.ConfigurationTarget.Global);
        assert.ok(!value.includes('secret'), `password must be stripped from config value, got: ${value}`);
        assert.ok(!value.includes('user'), `username must be stripped from config value, got: ${value}`);
        assert.ok(value.includes('proxy.example'), `host must be preserved in config value, got: ${value}`);
    });

    test('valid URL with credentials + Manual mode: applyProxySettings receives full URL, config gets stripped URL', async () => {
        showInputBoxStub.resolves('http://user:secret@proxy.example:8080');
        const { ctx, applyCalls } = createContext({
            mode: ProxyMode.Manual,
            manualProxyUrl: 'http://old.example:8080'
        });

        const result = await executeConfigureUrl(ctx);

        assert.strictEqual(result.success, true);
        assert.deepStrictEqual(applyCalls, [
            { url: 'http://user:secret@proxy.example:8080', enabled: true }
        ]);
        const [, configValue] = configUpdateStub.firstCall.args as [string, string, vscode.ConfigurationTarget];
        assert.ok(!configValue.includes('secret'), `password must not leak into settings, got: ${configValue}`);
    });

    test('error thrown during state read: returns failure and surfaces configureUrlFailed', async () => {
        showInputBoxStub.resolves('http://new.example:3128');
        const { ctx, notifications, applyCalls, counters } = createContext(
            { mode: ProxyMode.Manual },
            {
                getProxyState: async () => {
                    throw new Error('state read boom');
                }
            }
        );

        const result = await executeConfigureUrl(ctx);

        assert.strictEqual(result.success, false);
        assert.ok(result.error, 'expected an error to be returned');
        assert.strictEqual(result.error?.message, 'state read boom');
        assert.deepStrictEqual(applyCalls, []);
        assert.strictEqual(counters.saveStateCalls, 0);
        sinon.assert.notCalled(showInputBoxStub);
        sinon.assert.notCalled(configUpdateStub);
        const errorNotif = notifications.find(n => n.type === 'error');
        assert.ok(errorNotif, 'expected error notification');
        assert.strictEqual(errorNotif?.key, 'error.configureUrlFailed');
    });

    test('error thrown during applyProxySettings is caught and reported to the user', async () => {
        // Regression guard: handleProxyUrlInput must be awaited so post-input
        // errors stay inside the outer try/catch and surface to the user via
        // 'error.configureUrlFailed' instead of escaping as a rejected promise.
        showInputBoxStub.resolves('http://new.example:3128');
        const { ctx, getState, notifications } = createContext(
            { mode: ProxyMode.Manual, manualProxyUrl: 'http://old.example:8080' },
            {
                applyProxySettings: async () => {
                    throw new Error('apply boom');
                }
            }
        );

        const result = await executeConfigureUrl(ctx);

        assert.strictEqual(result.success, false);
        assert.ok(result.error, 'failure result should carry an error');

        // Save-side effects still happen before the apply throws.
        assert.strictEqual(getState().manualProxyUrl, 'http://new.example:3128');
        sinon.assert.calledOnce(configUpdateStub);

        const errorNotif = notifications.find(n => n.type === 'error');
        assert.ok(errorNotif, 'user must see an error notification');
        assert.strictEqual(errorNotif?.key, 'error.configureUrlFailed');
    });

    test('invalid URL with a "/" in the password: error details carry only the masked value (PR #113 review)', async () => {
        // Regression for the Codex review finding on PR #113: a password such
        // as "pa/ss" makes new URL() reject the whole URL, so the details
        // shown for 'error.invalidProxyUrl' depend entirely on the text masker.
        const capturedDetails: unknown[] = [];
        const { ctx } = createContext({ mode: ProxyMode.Off }, {
            sanitizer: new InputSanitizer(),
            userNotifier: {
                showSuccess: () => {},
                showWarning: () => {},
                showError: () => {},
                showErrorWithDetails: async (_message, details) => {
                    capturedDetails.push(details);
                },
                showProgressNotification: async (_title, task) =>
                    task({ report: () => {} } as vscode.Progress<{ message?: string; increment?: number }>)
            }
        });

        await showInvalidProxyUrl(ctx, 'http://user:pa/ss@host:8080', i18n);

        assert.strictEqual(capturedDetails.length, 1);
        const serialized = JSON.stringify(capturedDetails[0]);
        assert.ok(!serialized.includes('pa/ss'), `details leak the password: ${serialized}`);
        assert.ok(!serialized.includes('ss@'), `details leak the password tail: ${serialized}`);

        // A password that starts with "/" parses as host "user" with an empty
        // port, so the raw-text pass before parsing has to mask it; the
        // details must carry neither the password nor its "abc@" tail.
        capturedDetails.length = 0;
        await showInvalidProxyUrl(ctx, 'http://user:/abc@host:8080', i18n);

        assert.strictEqual(capturedDetails.length, 1);
        const serialized2 = JSON.stringify(capturedDetails[0]);
        assert.ok(!serialized2.includes('/abc'), `details leak the password: ${serialized2}`);
        assert.ok(!serialized2.includes('abc@'), `details leak the password tail: ${serialized2}`);

        // Whitespace + "/" passwords: only the pre-#108 loose display
        // fallbacks mask these; the details must never contain "pa ss".
        for (const value of [
            'http://user:pa ss/x@host:8080',
            'http://user:/pa ss@host:8080'
        ]) {
            capturedDetails.length = 0;
            await showInvalidProxyUrl(ctx, value, i18n);

            assert.strictEqual(capturedDetails.length, 1);
            const serialized3 = JSON.stringify(capturedDetails[0]);
            assert.ok(!serialized3.includes('pa ss'), `details leak the password: ${serialized3}`);
        }
    });

    suite('credential-bearing stored URL (#108)', () => {
        function realManager() {
            return createRealStateManager(config => getConfigurationStub.returns(config));
        }

        function realManagerContext(manager: ProxyStateManager): CommandContext {
            const { ctx } = createContext({ mode: ProxyMode.Auto });
            ctx.getProxyState = () => manager.getState();
            ctx.saveProxyState = (state) => manager.saveState(state);
            ctx.commitProxyState = (expected, next) => manager.commitState(expected, next);
            return ctx;
        }

        test('prefill shows the credential-free URL, never the password', async () => {
            const { manager } = realManager();
            await manager.saveState({
                mode: ProxyMode.Auto,
                manualProxyUrl: 'http://user:secret@proxy.example:8080'
            } as ProxyState);
            showInputBoxStub.resolves(undefined);

            await executeConfigureUrl(realManagerContext(manager));

            const options = showInputBoxStub.firstCall.args[0] as vscode.InputBoxOptions;
            assert.strictEqual(options.value, 'http://proxy.example:8080');
            assert.ok(!String(options.value).includes('secret'), `prefill leaked: ${options.value}`);
        });

        test('a stored value that is not a valid proxy URL prefills empty', async () => {
            const { manager } = realManager();
            await manager.saveState({
                mode: ProxyMode.Auto,
                manualProxyUrl: 'not a valid proxy url'
            } as ProxyState);
            showInputBoxStub.resolves(undefined);
            // Opening the prompt is not a rejection (#108): the quiet prefill
            // path must not log a validation error for the stored value.
            const errorStub = sandbox.stub(Logger, 'error');
            const warnStub = sandbox.stub(Logger, 'warn');

            await executeConfigureUrl(realManagerContext(manager));

            const options = showInputBoxStub.firstCall.args[0] as vscode.InputBoxOptions;
            assert.strictEqual(options.value, '',
                `a non-URL stored value must not be prefilled, got: ${options.value}`);
            sinon.assert.notCalled(errorStub);
            sinon.assert.notCalled(warnStub);
        });

        test('resubmitting the prefilled public URL keeps the stored credentials', async () => {
            const { manager, reload, persistedState } = realManager();
            await manager.saveState({
                mode: ProxyMode.Auto,
                manualProxyUrl: 'http://user:secret@proxy.example:8080'
            } as ProxyState);
            showInputBoxStub.callsFake(async (options?: vscode.InputBoxOptions) => options?.value);

            const result = await executeConfigureUrl(realManagerContext(manager));
            assert.strictEqual(result.success, true);

            // The keep-branch decides the persisted bookkeeping, not only the
            // hydrated URL: a reload re-derives the credentials from
            // SecretStorage by address, so only the committed markers show the
            // branch ran (#108).
            const persisted = persistedState();
            assert.strictEqual(persisted?.requiresAuth, true,
                'keeping the stored credentials must persist requiresAuth');
            assert.deepStrictEqual(persisted?.authRequiredProxyUrls,
                ['http://proxy.example:8080/'],
                'keeping the stored credentials must persist the address marker');

            const reloaded = await reload();
            assert.ok(
                reloaded.manualProxyUrl?.includes('secret'),
                `expected hydrated credentials, got: ${reloaded.manualProxyUrl}`
            );
            assert.strictEqual(reloaded.requiresAuth, true);
            assert.deepStrictEqual(reloaded.authRequiredProxyUrls, ['http://proxy.example:8080/']);
        });

        test('submitting the same address with new credentials replaces them', async () => {
            const { manager, reload } = realManager();
            await manager.saveState({
                mode: ProxyMode.Auto,
                manualProxyUrl: 'http://user:secret@proxy.example:8080'
            } as ProxyState);
            showInputBoxStub.resolves('http://other:replaced@proxy.example:8080');

            const result = await executeConfigureUrl(realManagerContext(manager));
            assert.strictEqual(result.success, true);

            const reloaded = await reload();
            assert.strictEqual(reloaded.manualProxyUrl, 'http://other:replaced@proxy.example:8080');
            assert.strictEqual(reloaded.requiresAuth, true);
            assert.deepStrictEqual(reloaded.authRequiredProxyUrls, ['http://proxy.example:8080/']);
        });

        test('rotating a live fallback survives a bookkeeping save and a reload (#193)', async () => {
            const { manager, reload, persistedState, secrets } = realManager();
            const original = 'http://user:original@proxy.example:8080';
            const replacement = 'http://user:replacement@proxy.example:8080';
            await manager.saveState({
                mode: ProxyMode.Auto,
                usingFallbackProxy: true,
                manualProxyUrl: original,
                autoProxyUrl: original,
                fallbackProxyUrl: original,
                lastSystemProxyUrl: original
            });
            showInputBoxStub.resolves(replacement);
            assert.strictEqual((await executeConfigureUrl(realManagerContext(manager))).success, true);

            const live = await manager.getState();
            assert.strictEqual(live.autoProxyUrl, replacement);
            assert.strictEqual(live.fallbackProxyUrl, replacement);
            assert.strictEqual(live.lastSystemProxyUrl, replacement);
            await manager.saveState({ ...live, lastTestTimestamp: 123 });
            const restored = await reload();
            assert.strictEqual(restored.manualProxyUrl, replacement);
            assert.strictEqual(restored.autoProxyUrl, replacement);
            assert.strictEqual(restored.fallbackProxyUrl, replacement);
            assert.strictEqual(restored.lastSystemProxyUrl, replacement);
            assert.doesNotMatch(JSON.stringify([...secrets.values()]), /original/);
            assert.doesNotMatch(JSON.stringify(persistedState()), /original|replacement/);
        });

        for (const next of ['', 'http://other.example:8080']) {
            test(`a ${next ? 'different' : 'cleared'} manual URL forgets the old login when returning to the address (#193)`, async () => {
                const { manager, reload, secrets } = realManager();
                const original = 'http://user:original@proxy.example:8080';
                await manager.saveState({
                    mode: ProxyMode.Off,
                    manualProxyUrl: original,
                    lastSystemProxyUrl: original
                });
                const ctx = realManagerContext(manager);
                showInputBoxStub.resolves(next);
                assert.strictEqual((await executeConfigureUrl(ctx)).success, true);
                await manager.saveState(await manager.getState());
                assert.strictEqual(secrets.has(getCredentialKeyForPublicUrl('http://proxy.example:8080/')), false);

                showInputBoxStub.resolves('http://proxy.example:8080');
                assert.strictEqual((await executeConfigureUrl(ctx)).success, true);
                assert.strictEqual((await manager.getState()).manualProxyUrl, 'http://proxy.example:8080');
                assert.doesNotMatch((await reload()).manualProxyUrl!, /@/);
            });
        }

        test('the first manual edit retires a login seeded from settings before a state was saved (#193)', async () => {
            const { manager, settings, secrets } = realManager();
            const key = getCredentialKeyForPublicUrl('http://proxy.example:8080/');
            settings.set('proxyUrl', 'http://user:original@proxy.example:8080');
            await manager.getState();
            assert.strictEqual(secrets.has(key), true);
            showInputBoxStub.resolves('http://other.example:8080');
            assert.strictEqual((await executeConfigureUrl(realManagerContext(manager))).success, true);
            assert.strictEqual(secrets.has(key), false);
        });

        test('a rejected rotation reports failure before a different login can appear on reload (#193)', async () => {
            const { extensionContext, manager, reload, settings } = realManager();
            const original = 'http://user:original@proxy.example:8080';
            await manager.saveState({ mode: ProxyMode.Off, manualProxyUrl: original });
            await manager.getState();
            sandbox.stub(extensionContext.secrets, 'store').rejects(new Error('access denied'));
            showInputBoxStub.resolves('http://user:replacement@proxy.example:8080');
            const outcome = await executeConfigureUrl(realManagerContext(manager));
            assert.strictEqual(outcome.success, false);
            assert.strictEqual(settings.has('proxyUrl'), false);
            assert.strictEqual((await manager.getState()).manualProxyUrl, original);
            assert.strictEqual((await reload()).manualProxyUrl, original);
        });

        test('a failed credential removal leaves the old manual selection in place and reports failure (#193)', async () => {
            const { extensionContext, manager, reload, settings } = realManager();
            const original = 'http://user:original@proxy.example:8080';
            await manager.saveState({ mode: ProxyMode.Off, manualProxyUrl: original });
            const ctx = realManagerContext(manager);
            await manager.getState();
            sandbox.stub(extensionContext.secrets, 'delete').rejects(new Error('access denied'));
            showInputBoxStub.resolves('');

            const outcome = await executeConfigureUrl(ctx);
            assert.strictEqual(outcome.success, false);
            assert.strictEqual(settings.has('proxyUrl'), false);
            assert.strictEqual((await reload()).manualProxyUrl, original);
        });

        test('changing a manual URL does not forget the credentials of a live system proxy (#193)', async () => {
            const { manager, reload } = realManager();
            const system = 'http://user:system@proxy.example:8080';
            await manager.saveState({
                mode: ProxyMode.Auto,
                manualProxyUrl: system,
                autoProxyUrl: system,
                lastDetectionSource: 'windows'
            });
            showInputBoxStub.resolves('http://other.example:8080');
            assert.strictEqual((await executeConfigureUrl(realManagerContext(manager))).success, true);
            assert.strictEqual((await reload()).autoProxyUrl, system);
        });

        test('submitting a different credential-free URL stores no credentials', async () => {
            const { manager, reload } = realManager();
            await manager.saveState({
                mode: ProxyMode.Auto,
                manualProxyUrl: 'http://user:secret@proxy.example:8080'
            } as ProxyState);
            showInputBoxStub.resolves('http://other.example:9000');

            const result = await executeConfigureUrl(realManagerContext(manager));
            assert.strictEqual(result.success, true);

            const reloaded = await reload();
            assert.strictEqual(reloaded.manualProxyUrl, 'http://other.example:9000');
            assert.strictEqual(reloaded.requiresAuth, undefined);
            assert.strictEqual(reloaded.authRequiredProxyUrls, undefined);
        });
    });

    suite('state committed while the input box is open (#135)', () => {
        interface RealHarness extends TestHarness {
            published: ProxyState[];
            persistedState: () => ProxyState | undefined;
            readState: () => Promise<ProxyState>;
            /** Another writer's commit: a toggle, a sync delivery, a test result. */
            commitFromAnotherWriter: (change: (current: ProxyState) => ProxyState) => Promise<void>;
        }

        /**
         * The command layer over a real ProxyStateManager. saveProxyState
         * saves and publishes the snapshot it is given, like the production
         * wiring in extension.ts; commitProxyState is the revision-checked
         * write the fix goes through.
         */
        async function realContext(initial: ProxyState): Promise<RealHarness> {
            const { manager, persistedState } = createRealStateManager(config => getConfigurationStub.returns(config));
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
                persistedState,
                readState: () => manager.getState(),
                commitFromAnotherWriter: async (change) => {
                    const current = await manager.getState();
                    const result = await manager.commitState(stateRevision(current), change({ ...current }));
                    assert.strictEqual(result.kind, 'committed', 'the other writer must land its commit');
                }
            };
        }

        test('a toggle to Off that landed while the input box was open is kept: the URL is saved, nothing is applied', async () => {
            const h = await realContext({
                mode: ProxyMode.Auto,
                autoProxyUrl: 'http://detected.example:8080',
                manualProxyUrl: 'http://old.example:8080'
            });
            showInputBoxStub.callsFake(async () => {
                await h.commitFromAnotherWriter(current => ({ ...current, mode: ProxyMode.Off }));
                return 'http://new.example:3128';
            });

            const result = await executeConfigureUrl(h.ctx);
            const after = await h.readState();

            assert.strictEqual(result.success, true);
            assert.strictEqual(after.mode, ProxyMode.Off, 'the toggle must not be rolled back to the pre-prompt mode');
            assert.strictEqual(after.manualProxyUrl, 'http://new.example:3128');
            assert.deepStrictEqual(h.applyCalls, []);
            assert.ok(
                h.published.every(state => state.mode === ProxyMode.Off),
                `no window may be told the pre-prompt mode, published: ${h.published.map(state => state.mode)}`
            );
        });

        test('fields another writer committed while the input box was open are kept', async () => {
            const h = await realContext({ mode: ProxyMode.Auto, autoProxyUrl: 'http://old.example:8080' });
            showInputBoxStub.callsFake(async () => {
                await h.commitFromAnotherWriter(current => ({
                    ...current,
                    autoProxyUrl: 'http://delivered.example:9090',
                    proxyReachable: false,
                    lastTestTimestamp: 4242
                }));
                return 'http://new.example:3128';
            });

            await executeConfigureUrl(h.ctx);
            const after = await h.readState();

            assert.strictEqual(after.manualProxyUrl, 'http://new.example:3128');
            assert.strictEqual(after.autoProxyUrl, 'http://delivered.example:9090');
            assert.strictEqual(after.proxyReachable, false);
            assert.strictEqual(after.lastTestTimestamp, 4242);
        });

        test('legacy Manual toggled to Off meanwhile: the new URL is saved, mode stays Off, nothing is applied', async () => {
            const h = createContext({ mode: ProxyMode.Manual, manualProxyUrl: 'http://old.example:8080' });
            showInputBoxStub.callsFake(async () => {
                const current = h.getState();
                await h.ctx.commitProxyState(stateRevision(current), { ...current, mode: ProxyMode.Off });
                return 'http://new.example:3128';
            });

            const result = await executeConfigureUrl(h.ctx);

            assert.strictEqual(result.success, true);
            assert.strictEqual(h.getState().mode, ProxyMode.Off);
            assert.strictEqual(h.getState().manualProxyUrl, 'http://new.example:3128');
            assert.deepStrictEqual(h.applyCalls, [], 'the mode that decides the apply is the latest one, not the pre-prompt one');
        });

        test('legacy Manual toggled to Off meanwhile: an empty URL is saved and no disable is applied', async () => {
            const h = createContext({ mode: ProxyMode.Manual, manualProxyUrl: 'http://old.example:8080' });
            showInputBoxStub.callsFake(async () => {
                const current = h.getState();
                await h.ctx.commitProxyState(stateRevision(current), { ...current, mode: ProxyMode.Off });
                return '';
            });

            const result = await executeConfigureUrl(h.ctx);

            assert.strictEqual(result.success, true);
            assert.strictEqual(h.getState().mode, ProxyMode.Off);
            assert.strictEqual(h.getState().manualProxyUrl, '');
            assert.deepStrictEqual(h.applyCalls, []);
        });

        test('a lost compare-and-set race refolds onto the winner\'s credential-bearing URL and the saved bookkeeping matches', async () => {
            const h = await realContext({ mode: ProxyMode.Auto, manualProxyUrl: 'http://old.example:8080' });
            const commitThroughManager = h.ctx.commitProxyState;
            let raced = false;
            h.ctx.commitProxyState = async (expected, next) => {
                if (!raced) {
                    raced = true;
                    // Wins the first compare-and-set: a detection with credentials.
                    await h.commitFromAnotherWriter(current => ({
                        ...current,
                        autoProxyUrl: 'http://user:secret@auto.example:8080'
                    }));
                }
                return commitThroughManager(expected, next);
            };
            showInputBoxStub.resolves('http://new.example:3128');

            const result = await executeConfigureUrl(h.ctx);

            assert.strictEqual(result.success, true);
            assert.ok(raced, 'the race must have happened');
            const persisted = h.persistedState();
            assert.strictEqual(persisted?.requiresAuth, true,
                'the live auto URL carries credentials, so the saved bookkeeping must say so');
            assert.deepStrictEqual(persisted?.authRequiredProxyUrls, ['http://auto.example:8080/']);
            assert.strictEqual(persisted?.manualProxyUrl, 'http://new.example:3128');
        });

        test('a Manual-mode save publishes the committed URL only after its apply finishes (#135)', async () => {
            // Legacy Manual is only reachable through an unnormalized read —
            // ProxyStateManager.getState migrates it to Auto — so this uses
            // the plain context whose getProxyState returns the Manual state.
            const h = createContext({ mode: ProxyMode.Manual, manualProxyUrl: 'http://old.example:8080' });
            const published: ProxyState[] = [];
            h.ctx.publishProxyState = async state => {
                published.push({ ...state });
            };
            showInputBoxStub.resolves('http://new.example:3128');
            let publishedBeforeApply: ProxyState[] = [];
            h.ctx.applyProxySettings = async (url, enabled) => {
                h.applyCalls.push({ url, enabled });
                publishedBeforeApply = [...published];
                // The real applier commits its per-target results on the
                // stored state; a failed target shows up as lastError.
                const current = h.getState();
                await h.ctx.commitProxyState(stateRevision(current), {
                    ...current,
                    gitConfigured: false,
                    lastError: 'git config failed'
                });
                return false;
            };

            const result = await executeConfigureUrl(h.ctx);

            assert.strictEqual(result.success, true);
            assert.deepStrictEqual(publishedBeforeApply, [],
                'peers must not see a converged state before its apply finished');
            assert.strictEqual(published.length, 1, 'only the post-apply state is published');
            assert.strictEqual(published[0].manualProxyUrl, 'http://new.example:3128');
            assert.strictEqual(published[0].convergencePending, false,
                'the pending flag is cleared before the publish');
            assert.strictEqual(published[0].lastError, 'git config failed',
                'the publish carries the failure the apply recorded');
            assert.strictEqual(h.getState().convergencePending, false);
        });

        test('a save that applies nothing still publishes at commit', async () => {
            const h = createContext({ mode: ProxyMode.Auto, autoProxyUrl: 'http://auto.example:8080' });
            const published: ProxyState[] = [];
            h.ctx.publishProxyState = async state => {
                published.push({ ...state });
            };
            showInputBoxStub.resolves('http://new.example:3128');

            await executeConfigureUrl(h.ctx);

            assert.deepStrictEqual(h.applyCalls, []);
            assert.strictEqual(published.length, 1, 'the non-applying save publishes at commit');
            assert.strictEqual(published[0].manualProxyUrl, 'http://new.example:3128');
            assert.notStrictEqual(published[0].convergencePending, true,
                'nothing was applied, so no pending flag belongs on the state');
        });

        test('a save that loses every compare-and-set race reports failure, writes no setting and applies nothing', async () => {
            const h = createContext({ mode: ProxyMode.Manual, manualProxyUrl: 'http://old.example:8080' });
            let commitAttempts = 0;
            h.ctx.commitProxyState = async (): Promise<StateCommitResult> => {
                commitAttempts++;
                return { kind: 'superseded', current: { ...h.getState() } };
            };
            showInputBoxStub.resolves('http://new.example:3128');

            const result = await executeConfigureUrl(h.ctx);

            assert.strictEqual(result.success, false);
            assert.ok(commitAttempts >= 1 && commitAttempts <= 3, `bounded attempts, got ${commitAttempts}`);
            assert.strictEqual(h.getState().manualProxyUrl, 'http://old.example:8080', 'nothing was stored');
            assert.deepStrictEqual(h.applyCalls, []);
            sinon.assert.notCalled(configUpdateStub);
            const errorNotif = h.notifications.find(n => n.type === 'error');
            assert.strictEqual(errorNotif?.key, 'error.configureUrlFailed');
        });
    });
});
