import * as assert from 'assert';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { executeToggleProxy } from '../../commands/ToggleProxyCommand';
import { CommandContext, CommandResult } from '../../commands/types';
import { ExtensionInitializer, InitializerContext } from '../../core/ExtensionInitializer';
import { ProxyActivity, ProxyMode, ProxyState } from '../../core/types';
import { I18nManager } from '../../i18n/I18nManager';
import * as connection from '../../utils/ProxyConnectionTest';
import * as detection from '../../utils/SystemProxyDetectionUtils';
import { stubAutoConnectionTestOptions } from '../autoConnectionTestSupport';

const fallback = 'http://fallback.example:8080';

function gate() {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    return { pending, release };
}

// All collaborators except the explicitly blocked operation return in microtasks.
// A turn boundary detects a queue waiting for that operation without timing the CPU.
async function withinTurn<T>(work: Promise<T>, stage: string): Promise<T> {
    let timeout!: NodeJS.Immediate;
    const nextTurn = new Promise<never>((_, reject) => {
        timeout = setImmediate(() => reject(new Error(`Still waiting for ${stage}`)));
    });
    try {
        return await Promise.race([work, nextTurn]);
    } finally {
        clearImmediate(timeout);
    }
}

function harness(sandbox: sinon.SinonSandbox) {
    let state: ProxyState = { mode: ProxyMode.Off, manualProxyUrl: fallback };
    const activities: Array<ProxyActivity | undefined> = [];
    const displays: ProxyMode[] = [];
    const applied: Array<{ url: string; enabled: boolean }> = [];
    const start = sandbox.stub().resolves();
    const publish = sandbox.stub().resolves();
    const success = sandbox.spy();
    const error = sandbox.spy();
    const ctx: CommandContext = {
        extensionContext: {} as vscode.ExtensionContext,
        getProxyState: async () => ({ ...state }),
        saveProxyState: async next => { state = { ...next }; },
        commitProxyState: async (expected, next) => {
            if ((state.revision ?? 0) !== expected) {
                return { kind: 'superseded', current: { ...state } };
            }
            state = { ...next, revision: expected + 1 };
            return { kind: 'committed', revision: expected + 1, state: { ...state } };
        },
        publishProxyState: publish,
        getNextMode: mode => mode === ProxyMode.Off ? ProxyMode.Auto : ProxyMode.Off,
        getActiveProxyUrl: current => current.mode === ProxyMode.Auto ? current.autoProxyUrl ?? '' : '',
        checkAndUpdateSystemProxy: async () => 'completed',
        startSystemProxyMonitoring: start,
        stopSystemProxyMonitoring: async () => {},
        applyProxySettings: async (url, enabled) => {
            applied.push({ url, enabled });
            return true;
        },
        updateStatusBar: next => { displays.push(next.mode); },
        setToggleActivity: activity => { activities.push(activity); },
        userNotifier: {
            showSuccess: success,
            showError: error,
            showErrorWithDetails: async () => { error(); },
            showWarning: sandbox.spy(),
            showProgressNotification: async (_title, task) => task({ report: () => {} })
        },
        sanitizer: { maskPassword: url => url }
    };
    function assertOff() {
        assert.strictEqual(state.mode, ProxyMode.Off);
        assert.ok(!state.convergencePending);
        assert.deepStrictEqual(applied, []);
        assert.ok(!displays.includes(ProxyMode.Auto));
        assert.strictEqual(activities.at(-1), undefined);
        sinon.assert.notCalled(start);
        sinon.assert.notCalled(publish);
        sinon.assert.notCalled(success);
        sinon.assert.notCalled(error);
    }
    return { ctx, activities, applied, start, success, assertOff };
}

// Exercise the real OS-read boundary and monitoring startup with the command's
// revision-checked store. No machine proxy settings are read or changed.
function wireDetection(ctx: CommandContext) {
    const initializer = new ExtensionInitializer({
        ...ctx,
        proxyStateManager: {
            getState: ctx.getProxyState, saveState: ctx.saveProxyState, commitState: ctx.commitProxyState
        },
        systemProxyDetector: { updateDetectionPriority: () => {} }
    } as unknown as InitializerContext);
    const monitor = initializer.initializeProxyMonitor();
    ctx.checkAndUpdateSystemProxy = signal => initializer.checkAndUpdateSystemProxy(signal);
    ctx.startSystemProxyMonitoring = (check, signal) => initializer.startSystemProxyMonitoring(check, signal);
    ctx.stopSystemProxyMonitoring = () => initializer.stopSystemProxyMonitoring();
    return { initializer, monitor };
}

async function expectCancelled(first: Promise<CommandResult>, second: Promise<CommandResult>) {
    const results = await withinTurn(Promise.all([first, second]), 'both cancelled toggles');
    assert.deepStrictEqual(results.map(r => r.success), [true, true]);
}

function holdFirstRetry(sandbox: sinon.SinonSandbox) {
    const sleeping = gate();
    const retry = gate();
    const probe = sandbox.stub(connection, 'testProxyConnectionParallel');
    probe.onFirstCall().resolves({ success: false, failureKind: 'endpointUnreachable', testUrls: [], errors: [] });
    probe.resolves({ success: true, testUrls: [], errors: [] });
    stubAutoConnectionTestOptions(sandbox, {
        sleep: () => { sleeping.release(); return retry.pending; }
    });
    return { sleeping, retry, probe };
}

suite('Toggle cancellation before applying Auto (#174)', () => {
    let sandbox: sinon.SinonSandbox;
    setup(() => {
        sandbox = sinon.createSandbox();
        I18nManager.getInstance().initialize('en');
        sandbox.stub(vscode.workspace, 'getConfiguration').returns({
            get: (key: string, value?: unknown) => key === 'enableFallback' ? true : value
        } as vscode.WorkspaceConfiguration);
        sandbox.stub(vscode.window, 'showWarningMessage').resolves(undefined);
    });
    teardown(() => sandbox.restore());

    test('a queued Off is still Off when a sync delivery clears the mode during a write (#176)', async () => {
        const { ctx, applied, success } = harness(sandbox);
        const writing = gate();
        const finish = gate();
        const url = 'http://system.example:3128';
        ctx.checkAndUpdateSystemProxy = async () => {
            await ctx.saveProxyState({ mode: ProxyMode.Off, autoProxyUrl: url });
            return 'completed';
        };
        const apply = ctx.applyProxySettings;
        ctx.applyProxySettings = async (value, enabled) => {
            if (enabled) {
                writing.release();
                await finish.pending;
            }
            return apply(value, enabled);
        };
        const first = executeToggleProxy(ctx);
        await withinTurn(writing.pending, 'settings write');
        const second = executeToggleProxy(ctx);
        await ctx.saveProxyState({ mode: ProxyMode.Off, autoProxyUrl: url, revision: 2 });
        assert.deepStrictEqual(applied, []);
        finish.release();
        await expectCancelled(first, second);
        assert.strictEqual((await ctx.getProxyState()).mode, ProxyMode.Off);
        // The first write completed *after* the sync, so it still needs cleanup.
        assert.deepStrictEqual(applied, [{ url, enabled: true }, { url: '', enabled: false }]);
        sinon.assert.neverCalledWith(success, 'message.proxyConfigured', sinon.match.any);
    });

    for (const sync of [false, true]) {
        test(`Off interrupts the monitoring startup read (remote Off: ${sync}) and ignores late results (#176)`, async () => {
            const { ctx, applied, success } = harness(sandbox);
            const { initializer, monitor } = wireDetection(ctx);
            const entered = gate();
            const late = gate();
            const url = 'http://system.example:8080';
            const detect = sandbox.stub(detection, 'detectSystemProxySettingsWithSource');
            detect.onFirstCall().resolves({ source: 'windows', proxyUrl: url });
            detect.onSecondCall().callsFake(async () => {
                entered.release();
                await late.pending;
                return { source: 'windows', proxyUrl: 'http://late.example:8080' };
            });
            const first = executeToggleProxy(ctx);
            try {
                await withinTurn(entered.pending, 'monitoring startup');
                const second = executeToggleProxy(ctx);
                if (sync) {
                    await ctx.saveProxyState({ mode: ProxyMode.Off, autoProxyUrl: url, revision: 10 });
                    await ctx.applyProxySettings('', false);
                    await ctx.stopSystemProxyMonitoring();
                }
                await expectCancelled(first, second);
                assert.strictEqual((await ctx.getProxyState()).mode, ProxyMode.Off);
                assert.strictEqual(initializer.isStartupTestStillPending(), false);
            } finally {
                late.release();
                await first;
                await new Promise<void>(resolve => setImmediate(resolve));
                await initializer.stopSystemProxyMonitoring();
            }
            assert.strictEqual(monitor.getState().isActive, false);
            assert.strictEqual((await ctx.getProxyState()).autoProxyUrl, url);
            assert.deepStrictEqual(applied, [{ url, enabled: true }, { url: '', enabled: false }]);
            sinon.assert.neverCalledWith(success, 'message.proxyConfigured', sinon.match.any);
            sinon.assert.calledTwice(detect);
        });
    }

    for (const age of [0, 3_600_000]) {
        test(`detection failure keeps Off with a system URL stored ${age}ms ago (#176)`, async () => {
            const { ctx, assertOff } = harness(sandbox);
            const initial = {
                mode: ProxyMode.Off, autoProxyUrl: 'http://old.example:3128', lastSystemProxyCheck: Date.now() - age
            };
            await ctx.saveProxyState(initial);
            const { initializer } = wireDetection(ctx);
            const detect = sandbox.stub(detection, 'detectSystemProxySettingsWithSource')
                .resolves({ proxyUrl: null, source: null, kind: 'unknown' });
            try {
                assert.strictEqual((await executeToggleProxy(ctx)).success, false);
                sinon.assert.calledOnce(detect);
                assert.deepStrictEqual(await ctx.getProxyState(), initial);
                assertOff();
            } finally {
                await initializer.stopSystemProxyMonitoring();
            }
        });
    }

    test('a new Auto waits for a cancelled OS read but never applies its old network (#176)', async () => {
        const { ctx, applied } = harness(sandbox);
        const { initializer } = wireDetection(ctx);
        const entered = gate();
        const late = gate();
        const url = 'http://new.example:3128';
        const detect = sandbox.stub(detection, 'detectSystemProxySettingsWithSource').resolves({ source: 'windows', proxyUrl: url });
        detect.onFirstCall().callsFake(async () => {
            entered.release();
            await late.pending;
            return { source: 'windows', proxyUrl: 'http://cancelled.example:8080' };
        });
        try {
            const first = executeToggleProxy(ctx);
            await withinTurn(entered.pending, 'first OS read');
            await expectCancelled(first, executeToggleProxy(ctx));
            const third = executeToggleProxy(ctx);
            await new Promise<void>(resolve => setImmediate(resolve));
            sinon.assert.calledOnce(detect);
            late.release();
            assert.ok((await withinTurn(third, 'fresh detection')).success);
            assert.deepStrictEqual(applied, [{ url, enabled: true }]);
            assert.strictEqual((await ctx.getProxyState()).mode, ProxyMode.Auto);
        } finally {
            late.release();
            await initializer.stopSystemProxyMonitoring();
        }
    });

    test('a lost detection commit cannot authorize a cached URL (#176)', async () => {
        const { ctx, applied, success } = harness(sandbox);
        const old = { mode: ProxyMode.Off, autoProxyUrl: 'http://old.example:8080' };
        await ctx.saveProxyState(old);
        const commit = ctx.commitProxyState;
        ctx.commitProxyState = async (revision, next) => {
            if (next.mode === ProxyMode.Off) {
                await ctx.saveProxyState({ ...old, revision: revision + 1 });
            }
            return commit(revision, next);
        };
        const { initializer } = wireDetection(ctx);
        sandbox.stub(detection, 'detectSystemProxySettingsWithSource')
            .resolves({ source: 'windows', proxyUrl: 'http://new.example:3128' });
        try {
            assert.strictEqual((await executeToggleProxy(ctx)).success, false);
            assert.strictEqual((await ctx.getProxyState()).mode, ProxyMode.Off);
            assert.deepStrictEqual(applied, []);
            sinon.assert.notCalled(success);
        } finally {
            await initializer.stopSystemProxyMonitoring();
        }
    });

    for (const kind of ['pac', 'wpad'] as const) {
        test(`${kind} with no fallback names the unsupported configuration in the setup prompt (#176)`, async () => {
            const { ctx, applied } = harness(sandbox);
            await ctx.saveProxyState({ mode: ProxyMode.Off, autoProxyUrl: 'http://old.example:3128' });
            const { initializer } = wireDetection(ctx);
            sandbox.stub(detection, 'detectSystemProxySettingsWithSource')
                .resolves({ source: 'windows', proxyUrl: null, kind, capability: 'unsupported' });
            try {
                assert.ok((await executeToggleProxy(ctx)).success);
                assert.ok(applied.every(apply => !apply.enabled));
                sinon.assert.calledWith(vscode.window.showWarningMessage as sinon.SinonStub,
                    I18nManager.getInstance().t('warning.unsupportedAutoConfig', { kind: kind.toUpperCase() }));
            } finally {
                await initializer.stopSystemProxyMonitoring();
            }
        });

        test(`a new ${kind} replaces cached routing and names the ignored auto-config exactly once (#176)`, async () => {
            const { ctx, applied, success } = harness(sandbox);
            await ctx.saveProxyState({
                mode: ProxyMode.Off, autoProxyUrl: 'http://old.example:3128', manualProxyUrl: fallback,
                lastSystemProxyCheck: Date.now(), autoHttpsProxyUrl: 'http://stale.example:3128'
            });
            const { initializer } = wireDetection(ctx);
            sandbox.stub(detection, 'detectSystemProxySettingsWithSource')
                .resolves({ source: 'windows', proxyUrl: null, kind, capability: 'unsupported' });
            const probe = sandbox.stub(connection, 'testProxyConnectionParallel')
                .resolves({ success: true, testUrls: [], errors: [] });
            try {
                assert.ok((await executeToggleProxy(ctx)).success);
                assert.deepStrictEqual(applied, [{ url: fallback, enabled: true }]);
                assert.strictEqual((await ctx.getProxyState()).autoHttpsProxyUrl, undefined);
                sinon.assert.calledOnce(probe);
                sinon.assert.calledOnceWithExactly(success, 'fallback.ignoringAutoConfig', { kind: kind.toUpperCase(), url: fallback });
            } finally {
                await initializer.stopSystemProxyMonitoring();
            }
        });
    }

    test('the notification Cancel action aborts the same test without queuing another toggle', async () => {
        const { ctx, assertOff } = harness(sandbox);
        const started = gate();
        let cancel!: () => void;
        ctx.userNotifier.showProgressNotification = async (_title, task, cancellable, onCancel) => {
            assert.ok(cancellable && onCancel);
            cancel = onCancel;
            return task({ report: () => {} });
        };
        const probe = sandbox.stub(connection, 'testProxyConnectionParallel').resolves({
            success: false, failureKind: 'endpointUnreachable', testUrls: [], errors: []
        });
        stubAutoConnectionTestOptions(sandbox, {
            sleep: () => { started.release(); return new Promise<void>(() => {}); }
        });
        const result = executeToggleProxy(ctx);
        await withinTurn(started.pending, 'retry');
        cancel();
        assert.ok((await withinTurn(result, 'notification cancellation')).success);
        sinon.assert.calledOnce(probe);
        assertOff();
    });

    test('Off finishes before a blocked system query returns and ignores its late result', async () => {
        const { ctx, assertOff, activities } = harness(sandbox);
        const entered = gate();
        const detector = gate();
        const probe = sandbox.stub(connection, 'testProxyConnectionParallel').resolves({
            success: true, testUrls: [], errors: []
        });
        ctx.checkAndUpdateSystemProxy = async () => {
            entered.release();
            await detector.pending;
            return 'completed';
        };
        const first = executeToggleProxy(ctx);
        try {
            await withinTurn(entered.pending, 'system query');
            assert.strictEqual(activities.at(-1)?.kind, 'checking');
            await expectCancelled(first, executeToggleProxy(ctx));
            assertOff();
        } finally {
            detector.release();
            await new Promise<void>(resolve => setImmediate(resolve));
        }
        assertOff();
        sinon.assert.notCalled(probe);
    });

    test('Off cancels the first retry wait, with no second probe even when the proxy returns', async () => {
        const { ctx, activities, assertOff } = harness(sandbox);
        const { sleeping, retry, probe } = holdFirstRetry(sandbox);
        const first = executeToggleProxy(ctx);
        try {
            await withinTurn(sleeping.pending, 'first retry wait');
            const activity = activities.at(-1);
            assert.ok(activity?.kind === 'retrying' && activity.cancellable);
            assert.deepStrictEqual([activity.attempt, activity.total], [1, 3]);
            await expectCancelled(first, executeToggleProxy(ctx));
            assertOff();
        } finally {
            retry.release();
            await new Promise<void>(resolve => setImmediate(resolve));
        }
        sinon.assert.calledOnce(probe);
        assertOff();
    });

    test('a successful CONNECT racing with Off cannot write settings or issue a success notification', async () => {
        const { ctx, assertOff } = harness(sandbox);
        const entered = gate();
        const connected = gate();
        sandbox.stub(connection, 'testProxyConnectionParallel').callsFake(async () => {
            entered.release();
            await connected.pending;
            return { success: true, testUrls: [], errors: [] };
        });
        const first = executeToggleProxy(ctx);
        try {
            await withinTurn(entered.pending, 'CONNECT');
            const second = executeToggleProxy(ctx);
            connected.release();
            await expectCancelled(first, second);
            assertOff();
        } finally {
            connected.release();
        }
    });

    test('a third click starts a fresh Auto request even before cancellation has unwound', async () => {
        const { ctx, applied, start, activities } = harness(sandbox);
        const { sleeping, retry, probe } = holdFirstRetry(sandbox);
        const first = executeToggleProxy(ctx);
        try {
            await withinTurn(sleeping.pending, 'first retry wait');
            const second = executeToggleProxy(ctx);
            const third = executeToggleProxy(ctx);
            await expectCancelled(first, second);
            assert.ok((await withinTurn(third, 'third click')).success);
        } finally {
            retry.release();
            await new Promise<void>(resolve => setImmediate(resolve));
        }
        assert.strictEqual((await ctx.getProxyState()).mode, ProxyMode.Auto);
        assert.deepStrictEqual(applied, [{ url: fallback, enabled: true }]);
        sinon.assert.calledOnce(start);
        sinon.assert.calledTwice(probe);
        assert.strictEqual(activities.at(-1), undefined);
    });
});
