import * as assert from 'assert';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { SystemProxyUpdateService } from '../../core/SystemProxyUpdateService';
import { detectWindowsProxy } from '../../config/PlatformProxyDetection';
import { handleProxyChanged } from '../../core/ExtensionProxyEventHandlers';
import { ProxyDetectionResult } from '../../monitoring/ProxyMonitor';
import { InitializerContext } from '../../core/ExtensionInitializerTypes';
import { ProxyMode, ProxyState } from '../../core/types';
import * as DetectUtils from '../../utils/SystemProxyDetectionUtils';

type ConnectionTesterStub = {
    testProxyAuto: sinon.SinonStub;
    [key: string]: unknown;
};

/**
 * What one test of the manual fallback can show, as the TestResult fields the
 * verdict reads (#97): the proxy answered, refused the connection, or the test
 * proves neither.
 */
const failedFallbackTest = (proxyUrl: string, overrides: Record<string, unknown>) => ({
    success: false,
    proxyUrl,
    testUrls: ['https://example.com'],
    errors: [{ url: 'https://example.com', message: 'failed' }],
    timestamp: 0,
    ...overrides
});
type FallbackTestCase = Array<[string, Record<string, unknown>]>;
const ANSWERED: FallbackTestCase = [
    ['a successful canary', { success: true, errors: [] }],
    ['a 407 from the fallback', { failureKind: 'authRequired', proxyEndpointOk: true }],
    ['a TCP connection to the fallback whose canary timed out', { failureKind: 'timeout', proxyConnected: true }]
];
const REFUSED: FallbackTestCase = [
    ['a refused connection (unreachable)', { failureKind: 'endpointUnreachable', proxyEndpointOk: false }]
];
const PROVES_NOTHING: FallbackTestCase = [
    ['a DNS failure (proves neither, #97)', { failureKind: 'dns' }],
    ['a timeout before any connection (proves neither, #97)', { failureKind: 'timeout' }]
];

suite('SystemProxyUpdateService Tests', () => {
    let sandbox: sinon.SinonSandbox;
    let state: ProxyState;
    let context: InitializerContext;
    let detectStub: sinon.SinonStub;
    let getConfigStub: sinon.SinonStub;
    let configValues: Record<string, unknown>;
    let connectionTester: ConnectionTesterStub | null;
    let applyProxyStub: sinon.SinonStub;
    let saveStateStub: sinon.SinonStub;
    let publishStateStub: sinon.SinonStub;
    let notifyStub: sinon.SinonStub;
    let warnStub: sinon.SinonStub;
    let service: SystemProxyUpdateService;

    setup(() => {
        sandbox = sinon.createSandbox();
        state = { mode: ProxyMode.Auto };
        configValues = { enableFallback: true };

        detectStub = sandbox.stub(DetectUtils, 'detectSystemProxySettingsWithSource');
        getConfigStub = sandbox.stub(vscode.workspace, 'getConfiguration').returns({
            get: (key: string, defaultValue?: unknown) =>
                Object.prototype.hasOwnProperty.call(configValues, key) ? configValues[key] : defaultValue,
            has: () => true,
            inspect: () => undefined,
            update: () => Promise.resolve()
        } as unknown as vscode.WorkspaceConfiguration);

        applyProxyStub = sandbox.stub().resolves(true);
        saveStateStub = sandbox.stub().callsFake(async (next: ProxyState) => {
            state = { ...next };
        });
        publishStateStub = sandbox.stub().resolves();
        notifyStub = sandbox.stub();
        warnStub = sandbox.stub();

        connectionTester = {
            testProxyAuto: sandbox.stub().resolves({
                success: true,
                proxyUrl: '',
                testUrls: [],
                errors: [],
                timestamp: 0
            })
        };

        context = {
            extensionContext: {} as vscode.ExtensionContext,
            proxyStateManager: {
                getState: sandbox.stub().callsFake(async () => ({ ...state })),
                saveState: saveStateStub
            } as unknown as InitializerContext['proxyStateManager'],
            publishProxyState: publishStateStub,
            proxyApplier: {
                applyProxy: applyProxyStub
            } as unknown as InitializerContext['proxyApplier'],
            systemProxyDetector: {} as unknown as InitializerContext['systemProxyDetector'],
            userNotifier: {
                showSuccess: notifyStub,
                showWarning: warnStub
            } as unknown as InitializerContext['userNotifier'],
            sanitizer: {
                maskPassword: (url: string) => url
            } as unknown as InitializerContext['sanitizer'],
            proxyChangeLogger: {} as unknown as InitializerContext['proxyChangeLogger']
        };

        service = new SystemProxyUpdateService(context, () => connectionTester as never);
    });

    teardown(() => {
        sandbox.restore();
    });

    test('Auto + detection success: updates state, applies, and notifies', async () => {
        state.mode = ProxyMode.Auto;
        detectStub.resolves({ proxyUrl: 'http://detected.example:8080', source: 'windows' });

        await service.checkAndUpdateSystemProxy();

        assert.strictEqual(state.autoProxyUrl, 'http://detected.example:8080');
        assert.strictEqual(state.systemProxyDetected, true);
        assert.strictEqual(state.lastDetectionSource, 'windows');
        sinon.assert.calledWith(publishStateStub, sinon.match({ autoProxyUrl: 'http://detected.example:8080' }));
        assert.strictEqual(state.autoModeOff, false);
        assert.strictEqual(state.usingFallbackProxy, false);
        assert.strictEqual(state.fallbackProxyUrl, undefined);
        sinon.assert.calledWith(applyProxyStub, 'http://detected.example:8080', true);
        sinon.assert.calledWith(notifyStub, 'message.systemProxyChanged', sinon.match.any);
    });

    test('Auto + detection success + same as before: saves state but does not re-apply or notify', async () => {
        state.mode = ProxyMode.Auto;
        state.autoProxyUrl = 'http://detected.example:8080';
        detectStub.resolves({ proxyUrl: 'http://detected.example:8080', source: 'windows' });

        await service.checkAndUpdateSystemProxy();

        sinon.assert.calledOnce(saveStateStub);
        sinon.assert.notCalled(applyProxyStub);
        sinon.assert.notCalled(notifyStub);
    });

    test('Auto + same HTTP but changed HTTPS: re-applies split routing', async () => {
        state = {
            mode: ProxyMode.Auto,
            autoProxyUrl: 'http://proxy-a.example.com:8080',
            autoHttpProxyUrl: 'http://proxy-a.example.com:8080',
            autoHttpsProxyUrl: 'http://proxy-b.example.com:8443',
            autoProxyKind: 'perSchemeProxy'
        };
        detectStub.resolves({
            proxyUrl: 'http://proxy-a.example.com:8080',
            source: 'environment',
            kind: 'perSchemeProxy',
            httpUrl: 'http://proxy-a.example.com:8080',
            httpsUrl: 'http://proxy-c.example.com:8443'
        });

        await service.checkAndUpdateSystemProxy();

        assert.strictEqual(state.autoHttpsProxyUrl, 'http://proxy-c.example.com:8443');
        sinon.assert.calledOnce(applyProxyStub);
    });

    test('Auto OFF + same detected URL: re-applies before presenting Auto ON', async () => {
        state = {
            mode: ProxyMode.Auto,
            autoProxyUrl: 'http://detected.example:8080',
            autoModeOff: true,
            gitConfigured: false,
            npmConfigured: false
        };
        detectStub.resolves({ proxyUrl: 'http://detected.example:8080', source: 'windows' });

        await service.checkAndUpdateSystemProxy();

        assert.strictEqual(state.autoModeOff, false);
        sinon.assert.calledOnceWithExactly(
            applyProxyStub,
            'http://detected.example:8080',
            true,
            undefined
        );
        sinon.assert.calledOnce(notifyStub);
    });

    test('same URL with a known target convergence failure: re-applies', async () => {
        state = {
            mode: ProxyMode.Auto,
            autoProxyUrl: 'http://detected.example:8080',
            autoModeOff: false,
            terminalEnvConfigured: false
        };
        detectStub.resolves({ proxyUrl: 'http://detected.example:8080', source: 'windows' });

        await service.checkAndUpdateSystemProxy();

        sinon.assert.calledOnce(applyProxyStub);
    });

    test('apply failure never emits a successful Auto change notification', async () => {
        state = { mode: ProxyMode.Auto };
        detectStub.resolves({ proxyUrl: 'http://detected.example:8080', source: 'windows' });
        applyProxyStub.resolves(false);

        await service.checkAndUpdateSystemProxy();

        sinon.assert.calledOnce(applyProxyStub);
        sinon.assert.notCalled(notifyStub);
    });

    test('apply-blocked Auto refreshes the status bar from persisted apply result', async () => {
        const updateStatusBar = sandbox.stub();
        context.updateStatusBar = updateStatusBar;
        state = { mode: ProxyMode.Auto };
        detectStub.resolves({ proxyUrl: 'http://detected.example:8080', source: 'windows' });
        applyProxyStub.callsFake(async () => {
            state.lastError = 'Proxy settings were not changed because the workspace is untrusted.';
            state.applyBlocked = 'untrustedWorkspace';
            return false;
        });

        await service.checkAndUpdateSystemProxy();

        sinon.assert.calledWith(updateStatusBar, sinon.match({
            applyBlocked: 'untrustedWorkspace',
            lastError: sinon.match(/untrusted/i)
        }));
    });

    test('a toggle completed during detection is not overwritten by the stale Auto snapshot', async () => {
        let resolveDetection!: (value: { proxyUrl: string | null; source: string | null }) => void;
        detectStub.returns(new Promise<{ proxyUrl: string | null; source: string | null }>(resolve => {
            resolveDetection = resolve;
        }));
        state = { mode: ProxyMode.Auto, autoProxyUrl: 'http://old.example:8080' };

        const update = service.checkAndUpdateSystemProxy();
        await Promise.resolve();
        state = { mode: ProxyMode.Off };
        resolveDetection({ proxyUrl: 'http://new.example:8080', source: 'windows' });
        await update;

        assert.strictEqual(state.mode, ProxyMode.Off);
        assert.strictEqual(state.autoProxyUrl, 'http://new.example:8080');
        sinon.assert.notCalled(applyProxyStub);
    });

    test('Auto + detection fails + fallback enabled + manual reachable: switches to fallback', async () => {
        state.mode = ProxyMode.Auto;
        state.manualProxyUrl = 'http://manual.example:3128';
        configValues.enableFallback = true;
        detectStub.resolves({ proxyUrl: null, source: null });
        connectionTester!.testProxyAuto.resolves({
            success: true,
            proxyUrl: 'http://manual.example:3128',
            testUrls: [],
            errors: [],
            timestamp: 0
        });

        await service.checkAndUpdateSystemProxy();

        assert.strictEqual(state.autoProxyUrl, 'http://manual.example:3128');
        assert.strictEqual(state.usingFallbackProxy, true);
        assert.strictEqual(state.fallbackProxyUrl, 'http://manual.example:3128');
        assert.strictEqual(state.autoModeOff, false);
        assert.strictEqual(state.lastDetectionSource, 'fallback');
        sinon.assert.calledWith(applyProxyStub, 'http://manual.example:3128', true);
        sinon.assert.calledWith(notifyStub, 'fallback.usingManualProxy', sinon.match.any);
    });

    test('Auto + detection fails + fallback 407 is not treated as unreachable', async () => {
        state.mode = ProxyMode.Auto;
        state.manualProxyUrl = 'http://manual.example:3128';
        configValues.enableFallback = true;
        detectStub.resolves({ proxyUrl: null, source: null });
        connectionTester!.testProxyAuto.resolves({
            success: false,
            proxyUrl: 'http://manual.example:3128',
            testUrls: ['https://www.github.com'],
            errors: [{ url: 'https://www.github.com', message: 'Proxy CONNECT failed with status 407' }],
            failureKind: 'authRequired',
            proxyEndpointOk: true,
            canaryHost: 'www.github.com',
            timestamp: 0
        });

        await service.checkAndUpdateSystemProxy();

        assert.strictEqual(state.autoProxyUrl, 'http://manual.example:3128');
        assert.strictEqual(state.usingFallbackProxy, true);
        assert.strictEqual(state.fallbackProxyUrl, 'http://manual.example:3128');
        assert.strictEqual(state.autoModeOff, false);
        sinon.assert.calledWith(applyProxyStub, 'http://manual.example:3128', true);
    });

    test('Auto + detection fails + fallback enabled + manual unreachable: enters autoModeOff', async () => {
        state.mode = ProxyMode.Auto;
        state.manualProxyUrl = 'http://manual.example:3128';
        configValues.enableFallback = true;
        detectStub.resolves({ proxyUrl: null, source: null });
        connectionTester!.testProxyAuto.resolves({
            success: false,
            proxyUrl: 'http://manual.example:3128',
            testUrls: ['https://example.com'],
            errors: [{ url: 'https://example.com', message: 'connect ECONNREFUSED 127.0.0.1:9' }],
            failureKind: 'endpointUnreachable',
            proxyEndpointOk: false,
            timestamp: 0
        });

        await service.checkAndUpdateSystemProxy();

        assert.strictEqual(state.autoProxyUrl, undefined);
        assert.strictEqual(state.autoModeOff, true);
        assert.strictEqual(state.usingFallbackProxy, false);
        assert.strictEqual(state.fallbackProxyUrl, undefined);
        assert.strictEqual(state.lastDetectionSource, undefined);
    });

    test('Auto + detection fails + fallback disabled: enters autoModeOff without testing manual', async () => {
        state.mode = ProxyMode.Auto;
        state.manualProxyUrl = 'http://manual.example:3128';
        configValues.enableFallback = false;
        detectStub.resolves({ proxyUrl: null, source: null });

        await service.checkAndUpdateSystemProxy();

        sinon.assert.notCalled(connectionTester!.testProxyAuto);
        assert.strictEqual(state.autoProxyUrl, undefined);
        assert.strictEqual(state.autoModeOff, true);
        assert.strictEqual(state.usingFallbackProxy, false);
        sinon.assert.calledWith(applyProxyStub, '', false, sinon.match({ silent: true }));
    });

    test('Auto + had detected proxy + detection now null + no fallback: clears and emits systemProxyRemoved', async () => {
        // Covers the message.systemProxyRemoved branch in notifyAutoProxyChange.
        // Prior state had an active autoProxyUrl, neither fallback nor manual
        // can stand in, so the proxy must be cleared and the user notified.
        state.mode = ProxyMode.Auto;
        state.autoProxyUrl = 'http://detected.example:8080';
        configValues.enableFallback = false;
        detectStub.resolves({ proxyUrl: null, source: null });

        await service.checkAndUpdateSystemProxy();

        assert.strictEqual(state.autoProxyUrl, undefined);
        assert.strictEqual(state.autoModeOff, true);
        assert.strictEqual(state.usingFallbackProxy, false);
        assert.strictEqual(state.fallbackProxyUrl, undefined);
        sinon.assert.calledWith(applyProxyStub, '', false, sinon.match({ silent: true }));
        sinon.assert.calledWith(notifyStub, 'message.systemProxyRemoved');
    });

    test('Auto + autoModeOff: self-repairs OFF even when URL was already empty', async () => {
        state.mode = ProxyMode.Auto;
        state.autoProxyUrl = undefined;
        state.gitConfigured = false;
        state.vscodeConfigured = false;
        state.npmConfigured = false;
        configValues.enableFallback = false;
        detectStub.resolves({ proxyUrl: null, source: null });

        await service.checkAndUpdateSystemProxy();

        assert.strictEqual(state.autoProxyUrl, undefined);
        assert.strictEqual(state.autoModeOff, true);
        sinon.assert.calledWith(applyProxyStub, '', false, sinon.match({ silent: true }));
        sinon.assert.notCalled(notifyStub);
    });

    test('Auto + detection fails + no manualProxyUrl: enters autoModeOff', async () => {
        state.mode = ProxyMode.Auto;
        configValues.enableFallback = true;
        detectStub.resolves({ proxyUrl: null, source: null });

        await service.checkAndUpdateSystemProxy();

        sinon.assert.notCalled(connectionTester!.testProxyAuto);
        assert.strictEqual(state.autoProxyUrl, undefined);
        assert.strictEqual(state.autoModeOff, true);
        sinon.assert.calledWith(applyProxyStub, '', false, sinon.match({ silent: true }));
    });

    test('Auto + fallback enabled + connection tester unavailable: treats as unreachable', async () => {
        state.mode = ProxyMode.Auto;
        state.manualProxyUrl = 'http://manual.example:3128';
        configValues.enableFallback = true;
        detectStub.resolves({ proxyUrl: null, source: null });
        connectionTester = null;

        await service.checkAndUpdateSystemProxy();

        assert.strictEqual(state.autoModeOff, true);
        assert.strictEqual(state.autoProxyUrl, undefined);
        sinon.assert.calledWith(applyProxyStub, '', false, sinon.match({ silent: true }));
    });

    test('Auto: transition from fallback back to detected proxy clears fallback flags', async () => {
        state.mode = ProxyMode.Auto;
        state.manualProxyUrl = 'http://manual.example:3128';
        state.autoProxyUrl = 'http://manual.example:3128';
        state.usingFallbackProxy = true;
        state.fallbackProxyUrl = 'http://manual.example:3128';
        detectStub.resolves({ proxyUrl: 'http://detected.example:8080', source: 'windows' });

        await service.checkAndUpdateSystemProxy();

        assert.strictEqual(state.autoProxyUrl, 'http://detected.example:8080');
        assert.strictEqual(state.usingFallbackProxy, false);
        assert.strictEqual(state.fallbackProxyUrl, undefined);
        sinon.assert.calledWith(applyProxyStub, 'http://detected.example:8080', true);
        sinon.assert.calledWith(notifyStub, 'message.systemProxyChanged', sinon.match.any);
    });

    test('Non-Auto: stale check (within 5min) skips detection when autoProxyUrl present', async () => {
        state.mode = ProxyMode.Manual;
        state.autoProxyUrl = 'http://cached.example:8080';
        state.lastSystemProxyCheck = Date.now() - 60_000;

        await service.checkAndUpdateSystemProxy();

        sinon.assert.notCalled(detectStub);
        sinon.assert.notCalled(saveStateStub);
    });

    test('Non-Auto: stale window expired triggers detection and saves without applying', async () => {
        state.mode = ProxyMode.Manual;
        state.autoProxyUrl = 'http://old.example:8080';
        state.lastSystemProxyCheck = Date.now() - 10 * 60_000;
        detectStub.resolves({ proxyUrl: 'http://fresh.example:8080', source: 'windows' });

        await service.checkAndUpdateSystemProxy();

        sinon.assert.calledOnce(detectStub);
        assert.strictEqual(state.autoProxyUrl, 'http://fresh.example:8080');
        sinon.assert.notCalled(applyProxyStub);
        sinon.assert.notCalled(notifyStub);
    });

    test('Off never supplies a recently used fallback as a cached system proxy (#174)', async () => {
        state.mode = ProxyMode.Off;
        state.manualProxyUrl = state.fallbackProxyUrl = state.autoProxyUrl = 'http://fallback.example:3128';
        state.usingFallbackProxy = true;
        state.lastSystemProxyCheck = Date.now();
        detectStub.resolves({ proxyUrl: null, source: null });
        await service.checkAndUpdateSystemProxy(new AbortController().signal);
        sinon.assert.calledOnce(detectStub);
        assert.strictEqual(state.autoProxyUrl, undefined);
        assert.strictEqual(state.usingFallbackProxy, false);
        assert.strictEqual(state.manualProxyUrl, 'http://fallback.example:3128');
        sinon.assert.notCalled(applyProxyStub);
    });

    test('Non-Auto + no autoProxyUrl: detection runs even with recent timestamp', async () => {
        state.mode = ProxyMode.Off;
        state.lastSystemProxyCheck = Date.now() - 30_000;
        detectStub.resolves({ proxyUrl: 'http://detected.example:8080', source: 'windows' });

        await service.checkAndUpdateSystemProxy();

        sinon.assert.calledOnce(detectStub);
        assert.strictEqual(state.autoProxyUrl, 'http://detected.example:8080');
        sinon.assert.notCalled(applyProxyStub);
    });

    test('Non-Auto + detection null: stores undefined for autoProxyUrl', async () => {
        state.mode = ProxyMode.Manual;
        state.manualProxyUrl = 'http://manual.example:3128';
        detectStub.resolves({ proxyUrl: null, source: null });

        await service.checkAndUpdateSystemProxy();

        assert.strictEqual(state.autoProxyUrl, undefined);
        sinon.assert.notCalled(applyProxyStub);
    });

    test('Auto + unsupported PAC without fallback: does not apply none', async () => {
        state.mode = ProxyMode.Auto;
        state.autoProxyUrl = 'http://detected.example:8080';
        configValues.enableFallback = false;
        detectStub.resolves({
            proxyUrl: null,
            source: 'windows',
            kind: 'pac',
            capability: 'unsupported'
        });

        await service.checkAndUpdateSystemProxy();

        assert.strictEqual(state.systemProxyDetected, true);
        assert.strictEqual(state.autoModeOff, false);
        assert.strictEqual(state.lastDetectionKind, 'pac');
        assert.strictEqual(state.lastDetectionCapability, 'unsupported');
        assert.strictEqual(state.autoProxyUrl, 'http://detected.example:8080');
        sinon.assert.notCalled(applyProxyStub);
        sinon.assert.neverCalledWith(notifyStub, 'message.systemProxyRemoved');
        sinon.assert.calledWith(warnStub, 'warning.unsupportedAutoConfig', sinon.match.any);
    });

    test('Auto + unsupported PAC + reachable fallback: uses fallback and says PAC is ignored', async () => {
        state.mode = ProxyMode.Auto;
        state.manualProxyUrl = 'http://manual.example:3128';
        configValues.enableFallback = true;
        detectStub.resolves({
            proxyUrl: null,
            source: 'linux',
            kind: 'pac',
            capability: 'unsupported'
        });
        connectionTester!.testProxyAuto.resolves({
            success: true,
            proxyUrl: 'http://manual.example:3128',
            testUrls: [],
            errors: [],
            timestamp: 0
        });

        await service.checkAndUpdateSystemProxy();

        assert.strictEqual(state.systemProxyDetected, true);
        assert.strictEqual(state.usingFallbackProxy, true);
        assert.strictEqual(state.autoProxyUrl, 'http://manual.example:3128');
        assert.strictEqual(state.autoModeOff, false);
        assert.strictEqual(state.lastDetectionKind, 'pac');
        sinon.assert.calledWith(applyProxyStub, 'http://manual.example:3128', true);
        sinon.assert.calledWith(notifyStub, 'fallback.ignoringAutoConfig', sinon.match.any);
        sinon.assert.neverCalledWith(notifyStub, 'fallback.usingManualProxy');
    });

    suite('unsupported PAC under Auto: OFF (#135)', () => {
        const removedProxy = 'http://removed.example:8080';
        const manualUrl = 'http://manual.example:3128';

        function autoOffState(): ProxyState {
            return {
                mode: ProxyMode.Auto,
                autoProxyUrl: removedProxy,
                autoModeOff: true,
                proxyReachable: false,
                usingFallbackProxy: false,
                gitConfigured: false,
                vscodeConfigured: false,
                npmConfigured: false
            };
        }

        const pacDetection = { proxyUrl: null, source: 'windows', kind: 'pac', capability: 'unsupported' };

        test('without a fallback, the PAC detection keeps Auto: OFF and applies nothing', async () => {
            state = autoOffState();
            configValues.enableFallback = false;
            detectStub.resolves(pacDetection);

            await service.checkAndUpdateSystemProxy();

            assert.strictEqual(state.autoModeOff, true, 'a PAC is not resolved, so it proves nothing about the removed proxy');
            assert.strictEqual(state.autoProxyUrl, removedProxy);
            assert.strictEqual(state.lastDetectionKind, 'pac');
            sinon.assert.notCalled(applyProxyStub);
            sinon.assert.neverCalledWith(publishStateStub, sinon.match({ autoModeOff: false }));
        });

        test('a manual fallback that does not answer keeps Auto: OFF and applies nothing', async () => {
            state = { ...autoOffState(), manualProxyUrl: manualUrl };
            configValues.enableFallback = true;
            detectStub.resolves(pacDetection);
            connectionTester!.testProxyAuto.resolves({
                success: false,
                proxyUrl: manualUrl,
                testUrls: ['https://example.com'],
                errors: [{ url: 'https://example.com', message: 'connect ECONNREFUSED 127.0.0.1:9' }],
                failureKind: 'endpointUnreachable',
                proxyEndpointOk: false,
                timestamp: 0
            });

            await service.checkAndUpdateSystemProxy();

            assert.strictEqual(state.autoModeOff, true);
            assert.strictEqual(state.usingFallbackProxy, false);
            sinon.assert.notCalled(applyProxyStub);
        });

        test('a manual fallback that answers is the proof: Auto: OFF is lifted and the fallback is applied', async () => {
            state = { ...autoOffState(), manualProxyUrl: manualUrl };
            configValues.enableFallback = true;
            detectStub.resolves(pacDetection);
            connectionTester!.testProxyAuto.resolves({
                success: true,
                proxyUrl: manualUrl,
                testUrls: [],
                errors: [],
                timestamp: 0
            });

            await service.checkAndUpdateSystemProxy();

            assert.strictEqual(state.autoModeOff, false);
            assert.strictEqual(state.usingFallbackProxy, true);
            assert.strictEqual(state.autoProxyUrl, manualUrl);
            sinon.assert.calledWith(applyProxyStub, manualUrl, true);
        });
    });

    test('getConfiguration is queried with otakProxy scope', async () => {
        state.mode = ProxyMode.Auto;
        state.manualProxyUrl = 'http://manual.example:3128';
        detectStub.resolves({ proxyUrl: null, source: null });

        await service.checkAndUpdateSystemProxy();

        sinon.assert.calledWith(getConfigStub, 'otakProxy');
    });

    suite('monitor-reported proxy loss uses the startup fallback rule (#85)', () => {
        const lossResult = (): ProxyDetectionResult => ({
            proxyUrl: null,
            source: null,
            timestamp: Date.now(),
            success: true
        });
        const unreachable = {
            success: false,
            proxyUrl: 'http://manual.example:3128',
            testUrls: ['https://example.com'],
            errors: [{ url: 'https://example.com', message: 'connect ECONNREFUSED 127.0.0.1:9' }],
            failureKind: 'endpointUnreachable' as const,
            proxyEndpointOk: false,
            timestamp: 0
        };

        setup(() => {
            state = {
                mode: ProxyMode.Auto,
                autoProxyUrl: 'http://detected.example:8080',
                autoModeOff: false,
                usingFallbackProxy: false,
                lastDetectionSource: 'windows',
                manualProxyUrl: 'http://manual.example:3128'
            };
            configValues.enableFallback = true;
        });

        test('reachable fallback: applies the manual URL and records the fallback', async () => {
            await handleProxyChanged(context, lossResult(), draft => service.resolveManualFallback(draft));

            sinon.assert.calledOnceWithExactly(connectionTester!.testProxyAuto, 'http://manual.example:3128');
            sinon.assert.calledWith(applyProxyStub, 'http://manual.example:3128', true);
            assert.strictEqual(state.autoProxyUrl, 'http://manual.example:3128');
            assert.strictEqual(state.usingFallbackProxy, true);
            assert.strictEqual(state.fallbackProxyUrl, 'http://manual.example:3128');
            assert.strictEqual(state.lastDetectionSource, 'fallback');
            assert.strictEqual(state.autoModeOff, false);
            sinon.assert.calledWith(notifyStub, 'fallback.usingManualProxy', sinon.match.any);
            sinon.assert.neverCalledWith(notifyStub, 'message.systemProxyRemoved');
        });

        test('unreachable fallback: Auto OFF and the lost proxy is removed', async () => {
            connectionTester!.testProxyAuto.resolves(unreachable);

            await handleProxyChanged(context, lossResult(), draft => service.resolveManualFallback(draft));

            sinon.assert.calledWith(applyProxyStub, '', false);
            assert.strictEqual(state.autoProxyUrl, undefined);
            assert.strictEqual(state.autoModeOff, true);
            assert.strictEqual(state.usingFallbackProxy, false);
        });

        test('connection tester unavailable: treated as unreachable, like startup', async () => {
            connectionTester = null;

            await handleProxyChanged(context, lossResult(), draft => service.resolveManualFallback(draft));

            sinon.assert.calledWith(applyProxyStub, '', false);
            assert.strictEqual(state.autoModeOff, true);
            assert.strictEqual(state.autoProxyUrl, undefined);
        });

        test('fallback disabled: no test, and the lost proxy is cleared without Auto OFF', async () => {
            configValues.enableFallback = false;

            await handleProxyChanged(context, lossResult(), draft => service.resolveManualFallback(draft));

            sinon.assert.notCalled(connectionTester!.testProxyAuto);
            sinon.assert.calledWith(applyProxyStub, '', false);
            assert.strictEqual(state.autoProxyUrl, undefined);
            assert.strictEqual(state.autoModeOff, false);
        });

        test('resolveManualFallback leaves state untouched when no fallback is configured', async () => {
            const draft: ProxyState = { mode: ProxyMode.Auto, autoProxyUrl: 'http://detected.example:8080' };
            const before = { ...draft };

            assert.strictEqual(await service.resolveManualFallback(draft), 'notConfigured');
            assert.deepStrictEqual(draft, before);

            configValues.enableFallback = false;
            const withManual: ProxyState = { ...draft, manualProxyUrl: 'http://manual.example:3128' };
            const beforeWithManual = { ...withManual };
            assert.strictEqual(await service.resolveManualFallback(withManual), 'notConfigured');
            assert.deepStrictEqual(withManual, beforeWithManual);
            sinon.assert.notCalled(connectionTester!.testProxyAuto);
        });
    });

    suite('the manual fallback retest while Auto is OFF without a system proxy (#152)', () => {
        const manual = 'http://manual.example:3128';
        const failed = (overrides: Record<string, unknown>) => failedFallbackTest(manual, overrides);
        const offWithoutSystemProxy = (): ProxyState => ({
            mode: ProxyMode.Auto,
            autoModeOff: true,
            usingFallbackProxy: false,
            manualProxyUrl: manual,
            lastDetectionKind: 'direct'
        });

        setup(() => {
            state = offWithoutSystemProxy();
            configValues.enableFallback = true;
        });

        for (const [name, result] of ANSWERED) {
            test(`${name} is proof: Auto leaves OFF on the fallback, applies it, and says so`, async () => {
                connectionTester!.testProxyAuto.resolves(failed(result));

                assert.strictEqual(await service.retestManualFallback(), 'settled');

                sinon.assert.calledOnceWithExactly(connectionTester!.testProxyAuto, manual);
                sinon.assert.calledWith(applyProxyStub, manual, true);
                assert.strictEqual(state.autoModeOff, false);
                assert.strictEqual(state.autoProxyUrl, manual);
                assert.strictEqual(state.usingFallbackProxy, true);
                assert.strictEqual(state.fallbackProxyUrl, manual);
                assert.strictEqual(state.lastDetectionSource, 'fallback');
                assert.strictEqual(state.convergencePending, false);
                sinon.assert.calledWith(notifyStub, 'fallback.usingManualProxy', sinon.match.any);
            });
        }

        for (const [name, result] of [...REFUSED, ...PROVES_NOTHING]) {
            test(`${name} keeps Auto: OFF and writes nothing`, async () => {
                connectionTester!.testProxyAuto.resolves(failed(result));

                assert.strictEqual(await service.retestManualFallback(), 'waiting');

                sinon.assert.calledOnce(connectionTester!.testProxyAuto);
                sinon.assert.notCalled(saveStateStub);
                sinon.assert.notCalled(applyProxyStub);
                sinon.assert.notCalled(notifyStub);
                assert.deepStrictEqual(state, offWithoutSystemProxy());
            });
        }

        const notAwaiting: Array<[string, () => void]> = [
            ['mode Off', () => { state.mode = ProxyMode.Off; }],
            ['mode Manual', () => { state.mode = ProxyMode.Manual; }],
            ['Auto not OFF', () => { state.autoModeOff = false; }],
            ['a system proxy held under Auto: OFF', () => { state.autoProxyUrl = 'http://detected.example:8080'; }],
            ['the fallback already in use', () => {
                state = { ...state, autoModeOff: false, autoProxyUrl: manual, usingFallbackProxy: true, fallbackProxyUrl: manual };
            }],
            ['no manual proxy configured', () => { state.manualProxyUrl = undefined; }],
            ['the fallback disabled', () => { configValues.enableFallback = false; }],
            ['no connection tester', () => { connectionTester = null; }]
        ];
        for (const [name, arrange] of notAwaiting) {
            test(`nothing is tested or written with ${name}`, async () => {
                arrange();
                const before = { ...state };

                assert.strictEqual(await service.retestManualFallback(), 'skipped');

                if (connectionTester) {
                    sinon.assert.notCalled(connectionTester.testProxyAuto);
                }
                sinon.assert.notCalled(saveStateStub);
                sinon.assert.notCalled(applyProxyStub);
                assert.deepStrictEqual(state, before);
            });
        }

        test('a toggle committed during the test makes the result stale: nothing is saved, applied, or announced', async () => {
            connectionTester!.testProxyAuto.callsFake(async () => {
                state = { ...state, mode: ProxyMode.Off };
                return failed({ success: true, errors: [] });
            });

            assert.strictEqual(await service.retestManualFallback(), 'settled');

            assert.strictEqual(state.mode, ProxyMode.Off);
            assert.strictEqual(state.usingFallbackProxy, false);
            sinon.assert.notCalled(saveStateStub);
            sinon.assert.notCalled(applyProxyStub);
            sinon.assert.notCalled(notifyStub);
        });
    });

    suite('Auto: OFF is left on the manual fallback only by a fallback that answers (#158)', () => {
        const manual = 'http://manual.example:3128';
        const removedProxy = 'http://removed.example:8080';
        const failed = (overrides: Record<string, unknown>) => failedFallbackTest(manual, overrides);

        // What Auto: OFF leaves behind when the system proxy did not answer.
        const autoOff = (): ProxyState => ({
            mode: ProxyMode.Auto,
            autoProxyUrl: removedProxy,
            autoModeOff: true,
            proxyReachable: false,
            usingFallbackProxy: false,
            manualProxyUrl: manual,
            gitConfigured: false,
            vscodeConfigured: false,
            npmConfigured: false
        });
        // A system proxy in use that nothing has judged unreachable.
        const autoOn = (): ProxyState => ({
            mode: ProxyMode.Auto,
            autoProxyUrl: removedProxy,
            autoModeOff: false,
            usingFallbackProxy: false,
            lastDetectionSource: 'windows',
            manualProxyUrl: manual
        });

        // The three events that look for the manual fallback once no system proxy
        // is found: startup, startup with a PAC/WPAD, and the monitor's report.
        const paths: Array<[string, () => Promise<void>]> = [
            ['startup without a system proxy', async () => {
                detectStub.resolves({ proxyUrl: null, source: null, kind: 'direct', capability: 'supported' });
                await service.checkAndUpdateSystemProxy();
            }],
            ['startup with an unsupported PAC', async () => {
                detectStub.resolves({ proxyUrl: null, source: 'windows', kind: 'pac', capability: 'unsupported' });
                await service.checkAndUpdateSystemProxy();
            }],
            ['a monitor report that the system proxy is gone', async () => {
                const lost: ProxyDetectionResult = { proxyUrl: null, source: null, timestamp: Date.now(), success: true };
                await handleProxyChanged(context, lost, draft => service.resolveManualFallback(draft));
            }]
        ];

        const assertStillOff = (): void => {
            assert.strictEqual(state.autoModeOff, true, 'Auto: OFF is not left');
            assert.strictEqual(state.usingFallbackProxy, false);
            assert.strictEqual(state.fallbackProxyUrl, undefined);
            assert.notStrictEqual(state.autoProxyUrl, manual);
            assert.deepStrictEqual(
                applyProxyStub.getCalls().filter(call => call.args[1] === true).map(call => call.args[0]),
                [],
                'nothing is enabled under Auto: OFF'
            );
            sinon.assert.neverCalledWith(notifyStub, 'fallback.usingManualProxy');
        };
        const assertFallbackEngaged = (): void => {
            assert.strictEqual(state.autoModeOff, false);
            assert.strictEqual(state.usingFallbackProxy, true);
            assert.strictEqual(state.fallbackProxyUrl, manual);
            assert.strictEqual(state.autoProxyUrl, manual);
            sinon.assert.calledWith(applyProxyStub, manual, true);
        };

        setup(() => {
            configValues.enableFallback = true;
        });

        for (const [pathName, run] of paths) {
            suite(pathName, () => {
                for (const [name, result] of ANSWERED) {
                    test(`from Auto: OFF, ${name} is proof: the fallback takes over`, async () => {
                        state = autoOff();
                        connectionTester!.testProxyAuto.resolves(failed(result));

                        await run();

                        sinon.assert.calledOnceWithExactly(connectionTester!.testProxyAuto, manual);
                        assertFallbackEngaged();
                    });
                }

                for (const [name, result] of [...REFUSED, ...PROVES_NOTHING]) {
                    test(`from Auto: OFF, ${name} is no proof: Auto: OFF stays and nothing is enabled`, async () => {
                        state = autoOff();
                        connectionTester!.testProxyAuto.resolves(failed(result));

                        await run();

                        sinon.assert.calledOnceWithExactly(connectionTester!.testProxyAuto, manual);
                        assertStillOff();
                    });
                }

                // Not Auto: OFF: the fallback is not judged yet, so only a refusal
                // keeps it from taking over (#67). The boundary of #158.
                for (const [name, result] of PROVES_NOTHING) {
                    test(`outside Auto: OFF, ${name} still lets the fallback take over (#67)`, async () => {
                        state = autoOn();
                        connectionTester!.testProxyAuto.resolves(failed(result));

                        await run();

                        assertFallbackEngaged();
                    });
                }
            });
        }

        test('resolveManualFallback answers Auto: OFF, and leaves the draft in it, for a fallback that is not proven', async () => {
            const draft = autoOff();
            connectionTester!.testProxyAuto.resolves(failed({ failureKind: 'dns' }));

            assert.strictEqual(await service.resolveManualFallback(draft), 'autoOff');

            assert.strictEqual(draft.autoModeOff, true);
            assert.strictEqual(draft.autoProxyUrl, undefined);
            assert.strictEqual(draft.usingFallbackProxy, false);
            assert.strictEqual(draft.fallbackProxyUrl, undefined);
        });

        test('resolveManualFallback engages a fallback that answers from Auto: OFF, and one not refused outside it', async () => {
            const fromOff = autoOff();
            connectionTester!.testProxyAuto.resolves(failed({ failureKind: 'authRequired', proxyEndpointOk: true }));
            assert.strictEqual(await service.resolveManualFallback(fromOff), 'engaged');
            assert.strictEqual(fromOff.autoModeOff, false);
            assert.strictEqual(fromOff.autoProxyUrl, manual);

            const fromOn = autoOn();
            connectionTester!.testProxyAuto.resolves(failed({ failureKind: 'dns' }));
            assert.strictEqual(await service.resolveManualFallback(fromOn), 'engaged');
            assert.strictEqual(fromOn.autoModeOff, false);
            assert.strictEqual(fromOn.autoProxyUrl, manual);

            // A state that never held Auto: OFF has no `autoModeOff` at all: it is not OFF (#67).
            const neverOff: ProxyState = { mode: ProxyMode.Auto, manualProxyUrl: manual };
            assert.strictEqual(await service.resolveManualFallback(neverOff), 'engaged');
            assert.strictEqual(neverOff.autoModeOff, false);
            assert.strictEqual(neverOff.autoProxyUrl, manual);
        });
    });

    suite('split-routing changes with the same primary URL (#108)', () => {
        type DetectedShape = {
            proxyUrl: string | null;
            source: 'windows' | 'environment';
            kind?: ProxyState['autoProxyKind'];
            httpUrl?: string;
            httpsUrl?: string;
            bypass?: string;
        };

        const singleProxyState = (bypass?: string, httpsUrl = 'http://proxy.example.com:8080'): ProxyState => ({
            mode: ProxyMode.Auto,
            autoProxyUrl: 'http://proxy.example.com:8080',
            autoHttpProxyUrl: 'http://proxy.example.com:8080',
            autoHttpsProxyUrl: httpsUrl,
            autoProxyKind: 'singleProxy',
            detectedBypass: bypass
        });

        const singleProxyDetection = (bypass?: string): DetectedShape => ({
            proxyUrl: 'http://proxy.example.com:8080',
            source: 'windows',
            kind: 'singleProxy',
            httpUrl: 'http://proxy.example.com:8080',
            httpsUrl: 'http://proxy.example.com:8080',
            bypass
        });

        const runStartupPath = async (seed: ProxyState, detected: DetectedShape): Promise<void> => {
            state = { ...seed };
            applyProxyStub.resetHistory();
            notifyStub.resetHistory();
            detectStub.reset();
            detectStub.resolves(detected);
            await service.checkAndUpdateSystemProxy();
        };

        const runMonitorPath = async (seed: ProxyState, detected: DetectedShape): Promise<void> => {
            state = { ...seed };
            applyProxyStub.resetHistory();
            notifyStub.resetHistory();
            const result: ProxyDetectionResult = {
                proxyUrl: detected.proxyUrl,
                source: detected.source,
                kind: detected.kind,
                httpUrl: detected.httpUrl,
                httpsUrl: detected.httpsUrl,
                bypass: detected.bypass,
                timestamp: Date.now(),
                success: true
            };
            await handleProxyChanged(context, result, draft => service.resolveManualFallback(draft));
        };

        const systemProxyChangedCalls = (): number =>
            notifyStub.getCalls().filter(call => call.args[0] === 'message.systemProxyChanged').length;

        test('bypass-only change with the same primary URL: applies and notifies', async () => {
            const transitions: Array<{ label: string; stored: string | undefined; detected: string | undefined }> = [
                { label: 'unset -> set', stored: undefined, detected: 'localhost,.corp.example' },
                { label: 'set -> different', stored: 'localhost', detected: 'localhost,.corp.example' },
                { label: 'set -> unset', stored: 'localhost,.corp.example', detected: undefined }
            ];

            for (const { label, stored, detected } of transitions) {
                await runStartupPath(singleProxyState(stored), singleProxyDetection(detected));

                assert.strictEqual(state.detectedBypass, detected, label);
                sinon.assert.calledOnce(applyProxyStub);
                sinon.assert.calledOnceWithExactly(notifyStub, 'message.systemProxyChanged', sinon.match.any);
            }
        });

        test('HTTP-side-only change in a per-scheme pair: applies and notifies', async () => {
            await runStartupPath({
                mode: ProxyMode.Auto,
                autoProxyUrl: 'http://proxy-a.example.com:8080',
                autoProxyKind: 'perSchemeProxy',
                autoHttpProxyUrl: 'http://proxy-a.example.com:8080',
                autoHttpsProxyUrl: 'http://proxy-b.example.com:8443'
            }, {
                proxyUrl: 'http://proxy-a.example.com:8080',
                source: 'environment',
                kind: 'perSchemeProxy',
                httpUrl: 'http://proxy-a2.example.com:8080',
                httpsUrl: 'http://proxy-b.example.com:8443'
            });

            assert.strictEqual(state.autoHttpProxyUrl, 'http://proxy-a2.example.com:8080');
            sinon.assert.calledOnce(applyProxyStub);
            sinon.assert.calledOnceWithExactly(notifyStub, 'message.systemProxyChanged', sinon.match.any);
        });

        test('identical detection, with and without a bypass list: neither applies nor notifies', async () => {
            await runStartupPath(
                singleProxyState('localhost,.corp.example'),
                singleProxyDetection('localhost,.corp.example')
            );

            sinon.assert.notCalled(applyProxyStub);
            sinon.assert.neverCalledWith(notifyStub, 'message.systemProxyChanged');

            await runStartupPath(singleProxyState(), singleProxyDetection());

            sinon.assert.notCalled(applyProxyStub);
            sinon.assert.neverCalledWith(notifyStub, 'message.systemProxyChanged');
        });

        test('Auto OFF + bypass-only change: still applies, as before', async () => {
            await runStartupPath({
                mode: ProxyMode.Auto,
                autoProxyUrl: 'http://proxy.example.com:8080',
                autoHttpProxyUrl: 'http://proxy.example.com:8080',
                autoHttpsProxyUrl: 'http://proxy.example.com:8080',
                autoProxyKind: 'singleProxy',
                detectedBypass: 'localhost',
                autoModeOff: true,
                gitConfigured: false,
                npmConfigured: false
            }, singleProxyDetection('localhost,.corp.example'));

            sinon.assert.calledOnce(applyProxyStub);
        });

        test('startup check and monitor agree on what counts as a change', async () => {
            const perSchemeSeed: ProxyState = {
                mode: ProxyMode.Auto,
                autoProxyUrl: 'http://proxy-a.example.com:8080',
                autoProxyKind: 'perSchemeProxy',
                autoHttpProxyUrl: 'http://proxy-a.example.com:8080',
                autoHttpsProxyUrl: 'http://proxy-b.example.com:8443'
            };
            const rows: Array<{
                label: string;
                seed: ProxyState;
                detected: DetectedShape;
                expected: { monitor: number; startup: number };
            }> = [
                {
                    label: 'no change',
                    seed: singleProxyState('localhost'),
                    detected: singleProxyDetection('localhost'),
                    expected: { monitor: 0, startup: 0 }
                },
                {
                    label: 'bypass-only change',
                    seed: singleProxyState('localhost'),
                    detected: singleProxyDetection('localhost,.corp.example'),
                    expected: { monitor: 1, startup: 1 }
                },
                {
                    label: 'HTTP-side-only change in a per-scheme pair',
                    seed: perSchemeSeed,
                    detected: {
                        proxyUrl: 'http://proxy-a.example.com:8080',
                        source: 'environment',
                        kind: 'perSchemeProxy',
                        httpUrl: 'http://proxy-a2.example.com:8080',
                        httpsUrl: 'http://proxy-b.example.com:8443'
                    },
                    expected: { monitor: 1, startup: 1 }
                },
                {
                    label: 'HTTPS-side-only change in a per-scheme pair',
                    seed: perSchemeSeed,
                    detected: {
                        proxyUrl: 'http://proxy-a.example.com:8080',
                        source: 'environment',
                        kind: 'perSchemeProxy',
                        httpUrl: 'http://proxy-a.example.com:8080',
                        httpsUrl: 'http://proxy-c.example.com:8443'
                    },
                    expected: { monitor: 1, startup: 1 }
                },
                {
                    label: 'new primary URL',
                    seed: singleProxyState(),
                    detected: {
                        proxyUrl: 'http://other.example.com:8080',
                        source: 'windows',
                        kind: 'singleProxy',
                        httpUrl: 'http://other.example.com:8080',
                        httpsUrl: 'http://other.example.com:8080'
                    },
                    expected: { monitor: 1, startup: 1 }
                },
                {
                    // Accepted divergence (#108): under singleProxy without a
                    // bypass list the apply ignores the stored http/https
                    // copies, so their drift is save-only on both paths, like
                    // the monitor decided in #93. Before this task the startup
                    // path applied on autoHttpsProxyUrl drift alone.
                    label: 'singleProxy HTTPS copy drift without a bypass list',
                    seed: singleProxyState(undefined, 'http://stale-https.example.com:8443'),
                    detected: singleProxyDetection(),
                    expected: { monitor: 0, startup: 0 }
                },
                {
                    // Once a bypass list is set, the single proxy's http/https
                    // copies are part of splitRoutingIdentity, so their drift
                    // counts as a change on both paths.
                    label: 'singleProxy HTTPS copy drift with the same bypass list set',
                    seed: singleProxyState('localhost', 'http://stale-https.example.com:8443'),
                    detected: singleProxyDetection('localhost'),
                    expected: { monitor: 1, startup: 1 }
                },
                {
                    // Intentional divergence: the monitor carries a test result
                    // and can tell "no new proof" apart (stillOffWithoutProof),
                    // while the startup check cannot and re-applies to turn
                    // Auto back ON. This is the behavior the "Auto OFF +
                    // bypass-only change" guard test above pins.
                    label: 'Auto OFF + bypass-only change',
                    seed: { ...singleProxyState('localhost'), autoModeOff: true },
                    detected: singleProxyDetection('localhost,.corp.example'),
                    expected: { monitor: 0, startup: 1 }
                }
            ];

            for (const row of rows) {
                await runMonitorPath(row.seed, row.detected);
                const monitorApplies = applyProxyStub.callCount;
                const monitorNotifications = systemProxyChangedCalls();

                await runStartupPath(row.seed, row.detected);
                const startupApplies = applyProxyStub.callCount;
                const startupNotifications = systemProxyChangedCalls();

                assert.strictEqual(monitorApplies, row.expected.monitor, `${row.label}: monitor apply count`);
                assert.strictEqual(startupApplies, row.expected.startup, `${row.label}: startup apply count`);
                const expectedNotifications = (applies: number) => (applies > 0 ? 1 : 0);
                assert.strictEqual(monitorNotifications, expectedNotifications(row.expected.monitor), `${row.label}: monitor systemProxyChanged`);
                assert.strictEqual(startupNotifications, expectedNotifications(row.expected.startup), `${row.label}: startup systemProxyChanged`);
            }
        });
    });

    suite('failed detection (#108)', () => {
        const unknownDetection = { proxyUrl: null, source: null, kind: 'unknown' as const };

        test('a Windows HTTPS-only setting preserves both applied routes and does not select the fallback (#193)', async () => {
            const previous: ProxyState = {
                mode: ProxyMode.Auto,
                autoProxyUrl: 'http://stored.example:8080',
                autoHttpProxyUrl: 'http://stored.example:8080',
                autoHttpsProxyUrl: 'http://stored-tls.example:8443',
                autoProxyKind: 'perSchemeProxy',
                manualProxyUrl: 'http://manual.example:3128',
                lastDetectionSource: 'windows',
                systemProxyDetected: true,
                autoModeOff: false,
                usingFallbackProxy: false
            };
            state = { ...previous };
            detectStub.callsFake(() => detectWindowsProxy(async () => ({
                stdout: 'ProxyEnable REG_DWORD 0x1\nProxyServer REG_SZ https=only.example:8080',
                stderr: ''
            })));
            assert.strictEqual(await service.checkAndUpdateSystemProxy(), 'detectionFailed');
            assert.deepStrictEqual(state, previous);
            sinon.assert.notCalled(saveStateStub);
            sinon.assert.notCalled(applyProxyStub);
            sinon.assert.notCalled(publishStateStub);
        });

        test('Auto + unknown detection keeps the stored proxy, the fallback flags and the targets', async () => {
            const seed: ProxyState = {
                mode: ProxyMode.Auto,
                autoProxyUrl: 'http://stored.example:8080',
                autoHttpProxyUrl: 'http://stored.example:8080',
                autoHttpsProxyUrl: 'http://stored-tls.example:8443',
                autoProxyKind: 'perSchemeProxy',
                manualProxyUrl: 'http://manual.example:3128',
                lastDetectionSource: 'windows',
                lastDetectionKind: 'perSchemeProxy',
                lastSystemProxyCheck: 1234,
                systemProxyDetected: true,
                autoModeOff: false,
                usingFallbackProxy: false,
                gitConfigured: true,
                npmConfigured: true
            };
            state = { ...seed };
            detectStub.resolves(unknownDetection);

            const outcome = await service.checkAndUpdateSystemProxy();

            assert.strictEqual(outcome, 'detectionFailed', 'callers can tell a failed query from no proxy');
            assert.deepStrictEqual(state, seed, 'state is exactly what it was');
            sinon.assert.notCalled(saveStateStub);
            sinon.assert.notCalled(applyProxyStub);
            sinon.assert.notCalled(publishStateStub);
            sinon.assert.notCalled(notifyStub);
            const testProxyAuto = (connectionTester as ConnectionTesterStub).testProxyAuto;
            sinon.assert.notCalled(testProxyAuto);
        });

        test('Auto engaged on the fallback stays engaged on an unknown detection', async () => {
            const seed: ProxyState = {
                mode: ProxyMode.Auto,
                autoProxyUrl: 'http://manual.example:3128',
                manualProxyUrl: 'http://manual.example:3128',
                usingFallbackProxy: true,
                fallbackProxyUrl: 'http://manual.example:3128',
                autoModeOff: false
            };
            state = { ...seed };
            detectStub.resolves(unknownDetection);

            await service.checkAndUpdateSystemProxy();

            assert.deepStrictEqual(state, seed);
            sinon.assert.notCalled(applyProxyStub);
        });

        test('a non-Auto mode keeps its detected proxy on an unknown detection', async () => {
            const seed: ProxyState = {
                mode: ProxyMode.Manual,
                autoProxyUrl: 'http://stored.example:8080',
                lastDetectionKind: 'singleProxy'
            };
            state = { ...seed };
            detectStub.resolves(unknownDetection);

            await service.checkAndUpdateSystemProxy();

            assert.deepStrictEqual(state, seed);
            sinon.assert.notCalled(saveStateStub);
        });

        test('a successful "no proxy" detection still clears Auto (the contrast case)', async () => {
            state = { mode: ProxyMode.Auto, autoProxyUrl: 'http://stored.example:8080' };
            detectStub.resolves({ proxyUrl: null, source: null, kind: 'direct' });

            await service.checkAndUpdateSystemProxy();

            assert.strictEqual(state.autoProxyUrl, undefined);
            assert.strictEqual(state.autoModeOff, true);
        });
    });
});
