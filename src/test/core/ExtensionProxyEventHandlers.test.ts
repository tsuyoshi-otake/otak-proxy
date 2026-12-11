import * as assert from 'assert';
import * as sinon from 'sinon';
import { handleProxyChanged, handleProxyStateChanged, handleProxyTestComplete } from '../../core/ExtensionProxyEventHandlers';
import { InitializerContext } from '../../core/ExtensionInitializerTypes';
import { ProxyDetectionResult } from '../../monitoring/ProxyMonitor';
import { captureLogicalGeneration, proxyUrlIdentity } from '../../core/LogicalGeneration';
import { ProxyMode, ProxyState } from '../../core/types';
import { isProxyEndpointReachable, TestResult } from '../../utils/ProxyUtils';
import type { ManualFallbackOutcome } from '../../core/SystemProxyUpdateService';
import { InputSanitizer } from '../../validation/InputSanitizer';
import { detectionSplitRoutingIdentity, splitRoutingIdentity } from '../../config/DetectedProxyValue';
import type { ReportedProxyChange } from '../../utils/ProxyTestTypes';

suite('ExtensionProxyEventHandlers Tests', () => {
    let sandbox: sinon.SinonSandbox;
    let state: ProxyState;
    let saveStateStub: sinon.SinonStub;
    let publishStateStub: sinon.SinonStub;
    let applyProxySettingsStub: sinon.SinonStub;
    let updateStatusBarStub: sinon.SinonStub;
    let context: InitializerContext;

    setup(() => {
        sandbox = sinon.createSandbox();
        state = {
            mode: ProxyMode.Auto,
            autoProxyUrl: 'http://proxy.example.com:8080',
            autoModeOff: false,
            usingFallbackProxy: true,
            fallbackProxyUrl: 'http://fallback.example.com:3128',
            gitConfigured: true,
            npmConfigured: true,
            vscodeConfigured: true
        };
        saveStateStub = sandbox.stub().callsFake(async (next: ProxyState) => {
            state = { ...next };
        });
        publishStateStub = sandbox.stub().resolves();
        applyProxySettingsStub = sandbox.stub().resolves(true);
        updateStatusBarStub = sandbox.stub();
        context = {
            proxyStateManager: {
                getState: sandbox.stub().callsFake(async () => ({ ...state })),
                saveState: saveStateStub
            },
            publishProxyState: publishStateStub,
            applyProxySettings: applyProxySettingsStub,
            updateStatusBar: updateStatusBarStub,
            userNotifier: {
                showSuccess: sandbox.stub(),
                showWarning: sandbox.stub()
            },
            sanitizer: {
                maskPassword: (url: string) => url
            }
        } as unknown as InitializerContext;
    });

    teardown(() => {
        sandbox.restore();
    });

    test('failed Auto connection test saves Auto OFF and disables managed targets', async () => {
        const testResult: TestResult = {
            success: false,
            proxyUrl: 'http://proxy.example.com:8080',
            testUrls: ['https://example.com'],
            errors: [{ url: 'https://example.com', message: 'connect ECONNREFUSED 127.0.0.1:9' }],
            failureKind: 'endpointUnreachable',
            proxyEndpointOk: false,
            canaryHost: 'example.com',
            timestamp: 1234
        };
        const startupTestState = { isPending: true };

        await handleProxyTestComplete(context, startupTestState, testResult);

        assert.strictEqual(state.autoModeOff, true);
        assert.strictEqual(state.proxyReachable, false);
        assert.strictEqual(state.usingFallbackProxy, false);
        assert.strictEqual(state.fallbackProxyUrl, undefined);
        assert.strictEqual(startupTestState.isPending, false);
        sinon.assert.calledOnce(saveStateStub);
        sinon.assert.calledOnceWithExactly(publishStateStub, sinon.match({ autoModeOff: true, proxyReachable: false }));
        sinon.assert.calledWith(updateStatusBarStub, sinon.match({ autoModeOff: true, proxyReachable: false }));
        sinon.assert.calledOnceWithExactly(applyProxySettingsStub, '', false, sinon.match({ silent: true }));
        sinon.assert.callOrder(saveStateStub, publishStateStub, applyProxySettingsStub);
    });

    test('407 authRequired does not Auto OFF or clear managed targets', async () => {
        const testResult: TestResult = {
            success: false,
            proxyUrl: 'http://proxy.example.com:8080',
            testUrls: ['https://www.github.com'],
            errors: [{ url: 'https://www.github.com', message: 'Proxy CONNECT failed with status 407' }],
            failureKind: 'authRequired',
            proxyEndpointOk: true,
            canaryHost: 'www.github.com',
            timestamp: 1234
        };

        await handleProxyTestComplete(context, { isPending: false }, testResult);

        assert.strictEqual(state.autoModeOff, false);
        assert.strictEqual(state.proxyReachable, true);
        assert.strictEqual(state.usingFallbackProxy, true);
        assert.strictEqual(state.fallbackProxyUrl, 'http://fallback.example.com:3128');
        sinon.assert.calledOnce(saveStateStub);
        sinon.assert.neverCalledWith(applyProxySettingsStub, '', false, sinon.match({ silent: true }));
        sinon.assert.notCalled(applyProxySettingsStub);
    });

    test('403 destinationForbidden does not Auto OFF or clear managed targets', async () => {
        const testResult: TestResult = {
            success: false,
            proxyUrl: 'http://proxy.example.com:8080',
            testUrls: ['https://www.google.com'],
            errors: [{ url: 'https://www.google.com', message: 'Proxy CONNECT failed with status 403' }],
            failureKind: 'destinationForbidden',
            proxyEndpointOk: true,
            canaryHost: 'www.google.com',
            timestamp: 1234
        };

        await handleProxyTestComplete(context, { isPending: false }, testResult);

        assert.strictEqual(state.autoModeOff, false);
        assert.strictEqual(state.proxyReachable, true);
        sinon.assert.notCalled(applyProxySettingsStub);
    });

    test('timeout canary failure does not Auto OFF or clear managed targets', async () => {
        const testResult: TestResult = {
            success: false,
            proxyUrl: 'http://proxy.example.com:8080',
            testUrls: ['https://www.microsoft.com'],
            errors: [{ url: 'https://www.microsoft.com', message: 'Connection timeout (3000ms)' }],
            failureKind: 'timeout',
            proxyEndpointOk: false,
            canaryHost: 'www.microsoft.com',
            timestamp: 1234
        };

        await handleProxyTestComplete(context, { isPending: false }, testResult);

        assert.strictEqual(state.autoModeOff, false);
        assert.strictEqual(state.proxyReachable, true);
        sinon.assert.notCalled(applyProxySettingsStub);
    });

    test('success:false without failureKind is not enough to clear managed targets', async () => {
        const testResult: TestResult = {
            success: false,
            proxyUrl: 'http://proxy.example.com:8080',
            testUrls: ['https://example.com'],
            errors: [{ url: 'https://example.com', message: 'timeout' }],
            timestamp: 1234
        };

        await handleProxyTestComplete(context, { isPending: false }, testResult);

        assert.strictEqual(state.autoModeOff, false);
        sinon.assert.notCalled(applyProxySettingsStub);
    });

    test('reachability false still Auto OFF and disables managed targets', async () => {
        await handleProxyStateChanged(context, {
            proxyUrl: 'http://proxy.example.com:8080',
            reachable: false,
            previousState: true
        });

        assert.strictEqual(state.autoModeOff, true);
        assert.strictEqual(state.proxyReachable, false);
        sinon.assert.calledOnceWithExactly(applyProxySettingsStub, 'http://proxy.example.com:8080', false, sinon.match({ silent: true }));
    });

    test('null detection while fallback is engaged is ignored (issue #29 guard)', async () => {
        // With echo suppression active, the monitor legitimately reports "no
        // system proxy" while the fallback proxy is applied. That must not
        // tear down the working fallback.
        state = {
            mode: ProxyMode.Auto,
            autoProxyUrl: 'http://fallback.example.com:3128',
            usingFallbackProxy: true,
            fallbackProxyUrl: 'http://fallback.example.com:3128',
            lastDetectionSource: 'fallback'
        };
        const result: ProxyDetectionResult = {
            proxyUrl: null,
            source: null,
            timestamp: Date.now(),
            success: true
        };

        const resolveManualFallback = sandbox.stub().resolves('engaged');

        await handleProxyChanged(context, result, resolveManualFallback);

        sinon.assert.notCalled(resolveManualFallback);
        assert.strictEqual(state.autoProxyUrl, 'http://fallback.example.com:3128');
        assert.strictEqual(state.usingFallbackProxy, true);
        assert.strictEqual(state.lastDetectionSource, 'fallback');
        sinon.assert.notCalled(saveStateStub);
        sinon.assert.notCalled(applyProxySettingsStub);
    });

    test('a genuinely detected proxy replaces the fallback and records provenance', async () => {
        state = {
            mode: ProxyMode.Auto,
            autoProxyUrl: 'http://fallback.example.com:3128',
            usingFallbackProxy: true,
            fallbackProxyUrl: 'http://fallback.example.com:3128',
            lastDetectionSource: 'fallback'
        };
        const result: ProxyDetectionResult = {
            proxyUrl: 'http://corp-proxy.example.com:8080',
            source: 'windows',
            timestamp: Date.now(),
            success: true
        };

        await handleProxyChanged(context, result);

        assert.strictEqual(state.autoProxyUrl, 'http://corp-proxy.example.com:8080');
        assert.strictEqual(state.usingFallbackProxy, false);
        assert.strictEqual(state.fallbackProxyUrl, undefined);
        assert.strictEqual(state.lastDetectionSource, 'windows');
        sinon.assert.calledWith(applyProxySettingsStub, 'http://corp-proxy.example.com:8080', true);
    });

    test('null detection without fallback still clears the proxy', async () => {
        state = {
            mode: ProxyMode.Auto,
            autoProxyUrl: 'http://old-proxy.example.com:8080',
            usingFallbackProxy: false,
            lastDetectionSource: 'windows'
        };
        const result: ProxyDetectionResult = {
            proxyUrl: null,
            source: null,
            timestamp: Date.now(),
            success: true
        };

        await handleProxyChanged(context, result);

        assert.strictEqual(state.autoProxyUrl, undefined);
        assert.strictEqual(state.lastDetectionSource, undefined);
        sinon.assert.calledWith(applyProxySettingsStub, '', false);
    });

    test('unsupported PAC detection does not apply none', async () => {
        state = {
            mode: ProxyMode.Auto,
            autoProxyUrl: 'http://old-proxy.example.com:8080',
            usingFallbackProxy: false,
            lastDetectionSource: 'windows'
        };
        const result: ProxyDetectionResult = {
            proxyUrl: null,
            source: 'windows',
            kind: 'pac',
            capability: 'unsupported',
            timestamp: Date.now(),
            success: true
        };

        await handleProxyChanged(context, result);

        assert.strictEqual(state.autoProxyUrl, 'http://old-proxy.example.com:8080');
        assert.strictEqual(state.autoModeOff, false);
        assert.strictEqual(state.systemProxyDetected, true);
        assert.strictEqual(state.lastDetectionKind, 'pac');
        assert.strictEqual(state.lastDetectionCapability, 'unsupported');
        sinon.assert.notCalled(applyProxySettingsStub);
        sinon.assert.calledOnce(saveStateStub);
    });

    test('unsupported PAC detection keeps Auto: OFF: nothing proves the proxy that was removed is back (#135)', async () => {
        state = {
            mode: ProxyMode.Auto,
            autoProxyUrl: 'http://old-proxy.example.com:8080',
            autoModeOff: true,
            proxyReachable: false,
            usingFallbackProxy: false,
            gitConfigured: false,
            vscodeConfigured: false,
            npmConfigured: false,
            lastDetectionSource: 'windows'
        };
        const result: ProxyDetectionResult = {
            proxyUrl: null,
            source: 'windows',
            kind: 'wpad',
            capability: 'unsupported',
            timestamp: Date.now(),
            success: true
        };

        await handleProxyChanged(context, result);

        assert.strictEqual(state.autoModeOff, true, 'a PAC/WPAD detection is not a successful connection test');
        assert.strictEqual(state.autoProxyUrl, 'http://old-proxy.example.com:8080');
        assert.strictEqual(state.lastDetectionKind, 'wpad');
        assert.strictEqual(state.lastDetectionCapability, 'unsupported');
        assert.strictEqual(state.systemProxyDetected, true);
        sinon.assert.notCalled(applyProxySettingsStub);
        sinon.assert.neverCalledWith(publishStateStub, sinon.match({ autoModeOff: false }));
        sinon.assert.calledWith(updateStatusBarStub, sinon.match({ autoModeOff: true }));
    });

    test('apply-blocked Auto does not toast success or paint the pre-apply snapshot', async () => {
        const showSuccess = context.userNotifier.showSuccess as sinon.SinonStub;
        applyProxySettingsStub.callsFake(async () => {
            state.lastError = 'Proxy settings were not changed because the workspace is untrusted.';
            state.applyBlocked = 'untrustedWorkspace';
            return false;
        });
        const result: ProxyDetectionResult = {
            proxyUrl: 'http://corp-proxy.example.com:8080',
            source: 'windows',
            timestamp: Date.now(),
            success: true
        };

        await handleProxyChanged(context, result);

        sinon.assert.calledOnce(applyProxySettingsStub);
        sinon.assert.notCalled(showSuccess);
        sinon.assert.calledWith(updateStatusBarStub, sinon.match({
            applyBlocked: 'untrustedWorkspace',
            lastError: sinon.match(/untrusted/i)
        }));
    });

    suite('system proxy lost mid-session (#85)', () => {
        const lostProxy = 'http://corp-proxy.example.com:8080';
        const manualUrl = 'http://alice:s3cret@fallback.example.com:3128';
        const lossResult = (): ProxyDetectionResult => ({
            proxyUrl: null,
            source: null,
            timestamp: Date.now(),
            success: true
        });

        // Stands in for SystemProxyUpdateService.resolveManualFallback: the
        // documented state mutation for each outcome, nothing else.
        const resolverFor = (outcome: ManualFallbackOutcome) => sandbox.stub().callsFake(async (draft: ProxyState) => {
            if (outcome === 'engaged') {
                draft.autoProxyUrl = draft.manualProxyUrl;
                draft.autoModeOff = false;
                draft.usingFallbackProxy = true;
                draft.fallbackProxyUrl = draft.manualProxyUrl;
                draft.lastDetectionSource = 'fallback';
            } else if (outcome === 'autoOff') {
                draft.autoProxyUrl = undefined;
                draft.autoModeOff = true;
                draft.usingFallbackProxy = false;
                draft.fallbackProxyUrl = undefined;
                draft.lastDetectionSource = undefined;
            }
            return outcome;
        });

        setup(() => {
            state = {
                mode: ProxyMode.Auto,
                autoProxyUrl: lostProxy,
                autoModeOff: false,
                usingFallbackProxy: false,
                lastDetectionSource: 'windows',
                manualProxyUrl: manualUrl
            };
            context.sanitizer = new InputSanitizer() as unknown as InitializerContext['sanitizer'];
        });

        test('a reachable manual fallback replaces the lost proxy and says so without the password', async () => {
            const resolve = resolverFor('engaged');
            const showSuccess = context.userNotifier.showSuccess as sinon.SinonStub;

            await handleProxyChanged(context, lossResult(), resolve);

            sinon.assert.calledOnce(resolve);
            sinon.assert.calledOnceWithExactly(applyProxySettingsStub, manualUrl, true, undefined);
            assert.strictEqual(state.autoProxyUrl, manualUrl);
            assert.strictEqual(state.usingFallbackProxy, true);
            assert.strictEqual(state.fallbackProxyUrl, manualUrl);
            assert.strictEqual(state.lastDetectionSource, 'fallback');
            assert.strictEqual(state.autoModeOff, false);
            assert.strictEqual(state.convergencePending, false);
            sinon.assert.calledOnce(showSuccess);
            const [key, params] = showSuccess.firstCall.args;
            assert.strictEqual(key, 'fallback.usingManualProxy');
            assert.ok(!String(params.url).includes('s3cret'), `password leaked: ${params.url}`);
            assert.ok(String(params.url).includes('fallback.example.com:3128'));
        });

        test('a manual fallback that does not take over turns Auto OFF and removes the lost proxy', async () => {
            const showSuccess = context.userNotifier.showSuccess as sinon.SinonStub;

            await handleProxyChanged(context, lossResult(), resolverFor('autoOff'));

            sinon.assert.calledOnceWithExactly(applyProxySettingsStub, '', false, undefined);
            assert.strictEqual(state.autoProxyUrl, undefined);
            assert.strictEqual(state.autoModeOff, true);
            assert.strictEqual(state.usingFallbackProxy, false);
            sinon.assert.calledOnceWithExactly(showSuccess, 'message.systemProxyRemoved');
        });

        test('without a usable fallback the lost proxy is cleared as before', async () => {
            const resolve = resolverFor('notConfigured');

            await handleProxyChanged(context, lossResult(), resolve);

            sinon.assert.calledOnce(resolve);
            sinon.assert.calledOnceWithExactly(applyProxySettingsStub, '', false, undefined);
            assert.strictEqual(state.autoProxyUrl, undefined);
            assert.strictEqual(state.autoModeOff, false);
            assert.strictEqual(state.usingFallbackProxy, false);
        });

        test('a failing fallback resolution still clears the lost proxy', async () => {
            const resolve = sandbox.stub().rejects(new Error('tester crashed'));

            await handleProxyChanged(context, lossResult(), resolve);

            sinon.assert.calledOnceWithExactly(applyProxySettingsStub, '', false, undefined);
            assert.strictEqual(state.autoProxyUrl, undefined);
            assert.strictEqual(state.usingFallbackProxy, false);
            assert.strictEqual(state.convergencePending, false);
        });

        test('a detected proxy never consults the fallback', async () => {
            const resolve = resolverFor('engaged');

            await handleProxyChanged(context, {
                proxyUrl: 'http://other-proxy.example.com:8080',
                source: 'windows',
                timestamp: Date.now(),
                success: true
            }, resolve);

            sinon.assert.notCalled(resolve);
            sinon.assert.calledOnceWithExactly(applyProxySettingsStub, 'http://other-proxy.example.com:8080', true, undefined);
        });

        test('a toggle committed during the fallback test drops the fallback result', async () => {
            const showSuccess = context.userNotifier.showSuccess as sinon.SinonStub;
            const engage = resolverFor('engaged');
            const resolve = sandbox.stub().callsFake(async (draft: ProxyState) => {
                // The user toggles Off while the fallback connection test runs.
                state = { ...state, mode: ProxyMode.Off, revision: 7 };
                return engage(draft);
            });

            await handleProxyChanged(context, lossResult(), resolve);

            sinon.assert.notCalled(applyProxySettingsStub);
            sinon.assert.notCalled(saveStateStub);
            sinon.assert.notCalled(showSuccess);
            assert.strictEqual(state.mode, ProxyMode.Off);
            assert.strictEqual(state.usingFallbackProxy, false);
        });

        test('a fallback with the same URL as the lost proxy still records the fallback', async () => {
            state.autoProxyUrl = manualUrl;

            await handleProxyChanged(context, lossResult(), resolverFor('engaged'));

            sinon.assert.calledOnceWithExactly(applyProxySettingsStub, manualUrl, true, undefined);
            assert.strictEqual(state.usingFallbackProxy, true);
            assert.strictEqual(state.fallbackProxyUrl, manualUrl);
            assert.strictEqual(state.lastDetectionSource, 'fallback');
        });
    });

    /**
     * #93 item 4: the monitor path dropped the per-scheme endpoints and the
     * bypass of a new detection, so the previous detection's values stayed in
     * state, and diagnostics compared npm against them (false, retryable
     * npm.managedProxyMismatch). ProxyApplier reads these committed fields.
     */
    suite('monitor-detected split routing (#93)', () => {
        const primary = 'http://proxy.example.com:8080';
        const secure = 'http://secure.example.com:8443';
        let atApply: ProxyState | undefined;

        const detection = (fields: Partial<ProxyDetectionResult>): ProxyDetectionResult => ({
            proxyUrl: primary,
            source: 'windows',
            timestamp: Date.now(),
            success: true,
            proxyReachable: true,
            ...fields
        });

        setup(() => {
            state = {
                mode: ProxyMode.Auto,
                autoProxyUrl: primary,
                autoModeOff: false,
                usingFallbackProxy: false,
                lastDetectionSource: 'windows',
                autoProxyKind: 'perSchemeProxy',
                autoHttpProxyUrl: primary,
                autoHttpsProxyUrl: secure,
                gitConfigured: true,
                npmConfigured: true,
                vscodeConfigured: true
            };
            atApply = undefined;
            applyProxySettingsStub.callsFake(async () => {
                atApply = { ...state };
                return true;
            });
        });

        test('a new primary URL does not keep the previous per-scheme https endpoint', async () => {
            await handleProxyChanged(context, detection({ proxyUrl: 'http://proxy2.example.com:8080', kind: 'singleProxy' }));

            sinon.assert.calledOnceWithExactly(applyProxySettingsStub, 'http://proxy2.example.com:8080', true, undefined);
            assert.ok(atApply);
            assert.strictEqual(atApply.autoProxyKind, 'singleProxy');
            assert.strictEqual(atApply.autoHttpsProxyUrl, undefined, 'apply must not see the stale https endpoint');
            assert.strictEqual(state.autoHttpProxyUrl, undefined);
            assert.strictEqual(state.autoHttpsProxyUrl, undefined);
        });

        test('an https-only change with the same primary URL is applied with the new endpoint', async () => {
            const showSuccess = context.userNotifier.showSuccess as sinon.SinonStub;
            const secure2 = 'http://secure2.example.com:8443';

            await handleProxyChanged(context, detection({ kind: 'perSchemeProxy', httpUrl: primary, httpsUrl: secure2 }));

            sinon.assert.calledOnceWithExactly(applyProxySettingsStub, primary, true, undefined);
            assert.ok(atApply);
            assert.strictEqual(atApply.autoHttpsProxyUrl, secure2);
            assert.strictEqual(state.autoHttpsProxyUrl, secure2);
            // Same notification SystemProxyUpdateService already shows for an https-only change.
            sinon.assert.calledWith(showSuccess, 'message.systemProxyChanged', { url: primary });
        });

        test('per-scheme back to a single proxy with the same primary URL is applied and clears https', async () => {
            await handleProxyChanged(context, detection({ kind: 'singleProxy' }));

            sinon.assert.calledOnce(applyProxySettingsStub);
            assert.ok(atApply);
            assert.strictEqual(atApply.autoProxyKind, 'singleProxy');
            assert.strictEqual(atApply.autoHttpsProxyUrl, undefined);
        });

        test('a bypass-only change is applied with the new bypass', async () => {
            const bypass = 'localhost;*.internal.example.com';

            await handleProxyChanged(context, detection({ kind: 'perSchemeProxy', httpUrl: primary, httpsUrl: secure, bypass }));

            sinon.assert.calledOnce(applyProxySettingsStub);
            assert.ok(atApply);
            assert.strictEqual(atApply.detectedBypass, bypass);
            assert.strictEqual(atApply.autoHttpsProxyUrl, secure);
        });

        test('an identical detection stays on the unchanged path', async () => {
            await handleProxyChanged(context, detection({ kind: 'perSchemeProxy', httpUrl: primary, httpsUrl: secure }));

            sinon.assert.notCalled(applyProxySettingsStub);
            sinon.assert.calledOnce(saveStateStub);
            assert.strictEqual(state.autoHttpsProxyUrl, secure);
        });

        test('a single proxy reporting its own http/https copies does not count as a split change', async () => {
            state.autoProxyKind = 'singleProxy';
            state.autoHttpProxyUrl = undefined;
            state.autoHttpsProxyUrl = undefined;

            await handleProxyChanged(context, detection({ kind: 'singleProxy', httpUrl: primary, httpsUrl: primary }));

            sinon.assert.notCalled(applyProxySettingsStub);
        });

        suite('under Auto: OFF', () => {
            // What Auto: OFF looks like after it removed the proxy: the removal
            // leaves every managed target's Configured flag false.
            setup(() => {
                state.autoModeOff = true;
                state.proxyReachable = false;
                state.gitConfigured = false;
                state.npmConfigured = false;
                state.vscodeConfigured = false;
            });

            test('a split-only change is saved for the recovery, not applied to the unreachable proxy', async () => {
                // The monitor runs no connection test when only the split changes,
                // so reachability is unknown; Auto: OFF already says this URL does not answer.
                const secure2 = 'http://secure2.example.com:8443';

                await handleProxyChanged(context, detection({
                    kind: 'perSchemeProxy', httpUrl: primary, httpsUrl: secure2, proxyReachable: undefined
                }));

                sinon.assert.notCalled(applyProxySettingsStub);
                sinon.assert.calledOnce(saveStateStub);
                assert.strictEqual(state.autoModeOff, true);
                assert.strictEqual(state.autoHttpsProxyUrl, secure2, 'the reachability recovery applies the saved endpoint');
            });

            test('a kind and bypass change saves the detection fields together', async () => {
                const bypass = 'localhost';
                state.lastDetectionKind = 'perSchemeProxy';

                await handleProxyChanged(context, detection({ kind: 'singleProxy', bypass, proxyReachable: undefined }));

                sinon.assert.notCalled(applyProxySettingsStub);
                assert.strictEqual(state.autoProxyKind, 'singleProxy');
                assert.strictEqual(state.lastDetectionKind, 'singleProxy');
                assert.strictEqual(state.autoHttpsProxyUrl, undefined);
                assert.strictEqual(state.detectedBypass, bypass);
            });

            test('the same detection without a new test does not retry the removed targets as enable failures', async () => {
                await handleProxyChanged(context, detection({
                    kind: 'perSchemeProxy', httpUrl: primary, httpsUrl: secure, proxyReachable: undefined
                }));

                sinon.assert.notCalled(applyProxySettingsStub);
                assert.strictEqual(state.autoModeOff, true);
            });

            test('a new failed test still goes through the removal path as before', async () => {
                const testResult: TestResult = {
                    success: false,
                    proxyUrl: primary,
                    testUrls: ['https://example.com'],
                    errors: [{ url: 'https://example.com', message: 'connect ECONNREFUSED 127.0.0.1:9' }],
                    failureKind: 'endpointUnreachable',
                    proxyEndpointOk: false
                };

                await handleProxyChanged(context, detection({
                    kind: 'perSchemeProxy', httpUrl: primary, httpsUrl: secure, testResult, proxyReachable: false
                }));

                sinon.assert.calledOnceWithExactly(applyProxySettingsStub, primary, false, undefined);
                assert.strictEqual(state.autoModeOff, true);
            });

            test('a successful test with a split change recovers and applies the new endpoint', async () => {
                const secure2 = 'http://secure2.example.com:8443';
                const testResult: TestResult = { success: true, proxyUrl: primary, testUrls: ['https://example.com'], errors: [] };

                await handleProxyChanged(context, detection({
                    kind: 'perSchemeProxy', httpUrl: primary, httpsUrl: secure2, testResult, proxyReachable: true
                }));

                sinon.assert.calledOnceWithExactly(applyProxySettingsStub, primary, true, undefined);
                assert.ok(atApply);
                assert.strictEqual(atApply.autoModeOff, false);
                assert.strictEqual(atApply.autoHttpsProxyUrl, secure2);
            });
        });

        test('no detected proxy clears the split fields', async () => {
            state.detectedBypass = 'localhost';

            await handleProxyChanged(context, detection({ proxyUrl: null, source: null }));

            sinon.assert.calledOnceWithExactly(applyProxySettingsStub, '', false, undefined);
            assert.strictEqual(state.autoProxyKind, undefined);
            assert.strictEqual(state.autoHttpProxyUrl, undefined);
            assert.strictEqual(state.autoHttpsProxyUrl, undefined);
            assert.strictEqual(state.detectedBypass, undefined);
        });
    });

    /**
     * #97: Auto: OFF is a verdict about one endpoint. It is entered on proof
     * that the endpoint is unreachable and left on proof that it is alive: a
     * success, a proxy response (407/403/5xx), or a TCP connection to the
     * proxy. A test that proves neither keeps the verdict for the same
     * endpoint; a new endpoint starts without one (#67: only proven
     * unreachability turns it OFF). Nothing enables while Auto: OFF holds.
     */
    suite('Auto: OFF endpoint verdict (#97)', () => {
        const primary = 'http://proxy.example.com:8080';
        // The same endpoint as primary: new URL() lowercases the host.
        const primaryRespelled = 'http://PROXY.example.com:8080';
        const other = 'http://proxy2.example.com:8080';
        const secure2 = 'http://secure2.example.com:8443';
        const startup = () => ({ isPending: false });
        let atApply: ProxyState[];

        const failed = (proxyUrl: string, fields: Partial<TestResult>): TestResult => ({
            success: false,
            proxyUrl,
            testUrls: ['https://www.github.com'],
            errors: [{ url: 'https://www.github.com', message: 'canary failed' }],
            proxyEndpointOk: false,
            ...fields
        });

        type Variant = { name: string; verdict: 'alive' | 'unknown' | 'unreachable'; make: (url: string) => TestResult };
        const variants: Variant[] = [
            { name: 'success', verdict: 'alive', make: url => ({ success: true, proxyUrl: url, testUrls: ['https://www.github.com'], errors: [], proxyEndpointOk: true }) },
            { name: '407 authRequired', verdict: 'alive', make: url => failed(url, { failureKind: 'authRequired', proxyEndpointOk: true }) },
            { name: '403 destinationForbidden', verdict: 'alive', make: url => failed(url, { failureKind: 'destinationForbidden', proxyEndpointOk: true }) },
            { name: '502 connectRejected', verdict: 'alive', make: url => failed(url, { failureKind: 'connectRejected', proxyEndpointOk: true }) },
            { name: 'timeout after the TCP connection', verdict: 'alive', make: url => failed(url, { failureKind: 'timeout', proxyConnected: true }) },
            { name: 'timeout before any TCP connection', verdict: 'unknown', make: url => failed(url, { failureKind: 'timeout' }) },
            { name: 'proxy host DNS failure', verdict: 'unknown', make: url => failed(url, { failureKind: 'dns' }) },
            { name: 'TLS failure', verdict: 'unknown', make: url => failed(url, { failureKind: 'protocol' }) },
            { name: 'endpointUnreachable', verdict: 'unreachable', make: url => failed(url, { failureKind: 'endpointUnreachable' }) }
        ];
        const byVerdict = (verdict: Variant['verdict']) => variants.filter(variant => variant.verdict === verdict);
        const success = byVerdict('alive')[0];
        const authRequired = byVerdict('alive')[1];
        const timeoutBeforeConnect = byVerdict('unknown')[0];
        const dnsFailure = byVerdict('unknown')[1];
        const unreachable = byVerdict('unreachable')[0];

        const detection = (
            proxyUrl: string,
            testResult?: TestResult,
            fields: Partial<ProxyDetectionResult> = {}
        ): ProxyDetectionResult => ({
            proxyUrl,
            source: 'windows',
            timestamp: Date.now(),
            success: true,
            ...(testResult ? { testResult, proxyReachable: isProxyEndpointReachable(testResult) } : {}),
            ...fields
        });
        const splitChange: Partial<ProxyDetectionResult> = { kind: 'perSchemeProxy', httpUrl: primary, httpsUrl: secure2 };

        const enableCalls = () => applyProxySettingsStub.getCalls().filter(call => call.args[1] === true);
        const assertNothingEnabledUnderAutoOff = (label: string) => {
            applyProxySettingsStub.getCalls().forEach((call, index) => {
                if (call.args[1] === true) {
                    assert.strictEqual(atApply[index].autoModeOff, false, `${label} enable #${index} ran under Auto: OFF`);
                }
            });
            if (state.autoModeOff === true) {
                assert.strictEqual(enableCalls().length, 0, `${label} Auto: OFF must not end with the proxy enabled`);
            }
        };

        const removalCalls = () => applyProxySettingsStub.getCalls().filter(call => call.args[1] === false);
        /** Compare-and-set commits, as ProxyStateManager does in production. */
        const useRevisionedStore = () => {
            state = { ...state, revision: 5 };
            (context.proxyStateManager as unknown as { commitState: unknown }).commitState =
                async (expectedRevision: number, next: ProxyState) => {
                    if ((state.revision ?? 0) !== expectedRevision) {
                        return { kind: 'superseded' as const, current: { ...state } };
                    }
                    state = { ...next, revision: expectedRevision + 1 };
                    return { kind: 'committed' as const, revision: expectedRevision + 1, state: { ...state } };
                };
        };
        /** Another writer that lands right after the handler's first commit. */
        const afterFirstCommit = (change: (committed: ProxyState) => ProxyState) => {
            saveStateStub.callsFake(async (next: ProxyState) => {
                state = saveStateStub.callCount === 1 ? change({ ...next }) : { ...next };
            });
        };
        const autoModeOffPublishedBeforeApply = () => publishStateStub.getCalls().some(call =>
            call.args[0].autoModeOff === false &&
            (applyProxySettingsStub.notCalled || call.calledBefore(applyProxySettingsStub.firstCall)));
        const autoOnState = () => offState({
            autoModeOff: false,
            proxyReachable: true,
            gitConfigured: true,
            npmConfigured: true,
            vscodeConfigured: true
        });

        const offState = (overrides: Partial<ProxyState> = {}): ProxyState => ({
            // Auto: OFF after it removed the proxy: every Configured flag is false.
            mode: ProxyMode.Auto,
            autoProxyUrl: primary,
            autoModeOff: true,
            proxyReachable: false,
            usingFallbackProxy: false,
            lastDetectionSource: 'windows',
            autoProxyKind: 'singleProxy',
            gitConfigured: false,
            npmConfigured: false,
            vscodeConfigured: false,
            ...overrides
        });

        setup(() => {
            state = offState();
            atApply = [];
            applyProxySettingsStub.callsFake(async () => {
                atApply.push({ ...state });
                return true;
            });
        });

        suite('a detection of the same endpoint', () => {
            for (const variant of byVerdict('alive')) {
                test(`${variant.name} leaves Auto: OFF and applies`, async () => {
                    await handleProxyChanged(context, detection(primary, variant.make(primary), splitChange));

                    sinon.assert.calledOnceWithExactly(applyProxySettingsStub, primary, true, undefined);
                    assert.strictEqual(atApply[0].autoModeOff, false);
                    assert.strictEqual(atApply[0].autoHttpsProxyUrl, secure2);
                    assert.strictEqual(state.autoModeOff, false);
                });
            }

            for (const variant of byVerdict('unknown')) {
                test(`${variant.name} keeps Auto: OFF and only saves the detection`, async () => {
                    const showSuccess = context.userNotifier.showSuccess as sinon.SinonStub;

                    await handleProxyChanged(context, detection(primary, variant.make(primary), splitChange));

                    sinon.assert.notCalled(applyProxySettingsStub);
                    sinon.assert.notCalled(showSuccess);
                    assert.strictEqual(state.autoModeOff, true);
                    assert.strictEqual(state.autoHttpsProxyUrl, secure2, 'saved for the recovery to apply');
                    assert.strictEqual(state.lastTestResult?.failureKind, variant.make(primary).failureKind);
                });
            }

            for (const variant of [undefined, ...byVerdict('unknown')]) {
                test(`spelled differently, ${variant?.name ?? 'without a test'} keeps Auto: OFF`, async () => {
                    // A raw string comparison took this for a new endpoint
                    // and enabled it without proof.
                    await handleProxyChanged(context, detection(primaryRespelled, variant?.make(primaryRespelled)));

                    sinon.assert.notCalled(applyProxySettingsStub);
                    assert.strictEqual(state.autoModeOff, true);
                    assert.strictEqual(state.autoProxyUrl, primaryRespelled, 'the detected spelling is saved');
                });
            }

            test('spelled differently, a success leaves Auto: OFF and applies', async () => {
                await handleProxyChanged(context, detection(primaryRespelled, success.make(primaryRespelled)));

                sinon.assert.calledOnceWithExactly(applyProxySettingsStub, primaryRespelled, true, undefined);
                assert.strictEqual(state.autoModeOff, false);
            });

            test('endpointUnreachable keeps Auto: OFF and repeats the removal', async () => {
                await handleProxyChanged(context, detection(primary, unreachable.make(primary), splitChange));

                assert.strictEqual(enableCalls().length, 0);
                assert.strictEqual(removalCalls().length, 1, 'same as before #97: a new unreachable result goes through apply');
                assert.strictEqual(state.autoModeOff, true);
            });
        });

        suite('a detection of a new endpoint', () => {
            for (const variant of [...byVerdict('alive'), ...byVerdict('unknown')]) {
                test(`${variant.name} starts the new endpoint in Auto and applies it`, async () => {
                    // Auto: OFF with no proxy at all (fallback missing or unreachable).
                    state = offState({ autoProxyUrl: undefined, autoProxyKind: undefined, lastDetectionSource: undefined });
                    const showSuccess = context.userNotifier.showSuccess as sinon.SinonStub;

                    await handleProxyChanged(context, detection(other, variant.make(other)));

                    sinon.assert.calledOnceWithExactly(applyProxySettingsStub, other, true, undefined);
                    assert.strictEqual(atApply[0].autoModeOff, false);
                    assert.strictEqual(state.autoModeOff, false);
                    // Unchanged notification rule: an applied detection says so.
                    sinon.assert.calledWith(showSuccess, 'message.systemProxyChanged', { url: other });
                });
            }

            test('a new endpoint without a connection test starts in Auto and applies it', async () => {
                await handleProxyChanged(context, detection(other));

                sinon.assert.calledOnceWithExactly(applyProxySettingsStub, other, true, undefined);
                assert.strictEqual(atApply[0].autoModeOff, false);
                assert.strictEqual(state.autoModeOff, false);
            });

            test('a new endpoint replacing the unreachable one is judged on its own test', async () => {
                await handleProxyChanged(context, detection(other, dnsFailure.make(other)));

                sinon.assert.calledOnceWithExactly(applyProxySettingsStub, other, true, undefined);
                assert.strictEqual(state.autoProxyUrl, other);
                assert.strictEqual(state.autoModeOff, false);
            });

            test('an unreachable new endpoint stays Auto: OFF and is not enabled', async () => {
                state = offState({ autoProxyUrl: undefined });

                await handleProxyChanged(context, detection(other, unreachable.make(other)));

                assert.strictEqual(enableCalls().length, 0);
                assert.strictEqual(state.autoModeOff, true);
            });
        });

        suite('a connection test of the current endpoint', () => {
            for (const variant of byVerdict('alive')) {
                test(`${variant.name} leaves Auto: OFF and applies in the same step`, async () => {
                    await handleProxyTestComplete(context, startup(), variant.make(primary));

                    sinon.assert.calledOnceWithExactly(applyProxySettingsStub, primary, true, sinon.match({ silent: true }));
                    assert.strictEqual(atApply[0].autoModeOff, false);
                    assert.strictEqual(state.autoModeOff, false);
                    // Same sequence as every other apply path: saved as
                    // pending, applied, then cleared and published.
                    assert.strictEqual(atApply[0].convergencePending, true, 'the apply runs on a state saved as pending');
                    assert.strictEqual(state.convergencePending, false, 'cleared once the apply finished');
                    assert.ok(!autoModeOffPublishedBeforeApply(), 'no window sees Auto back on before the apply');
                    sinon.assert.calledWith(publishStateStub, sinon.match({ autoModeOff: false, convergencePending: false }));
                });
            }

            for (const variant of byVerdict('unknown')) {
                test(`${variant.name} keeps Auto: OFF`, async () => {
                    await handleProxyTestComplete(context, startup(), variant.make(primary));

                    sinon.assert.notCalled(applyProxySettingsStub);
                    assert.strictEqual(state.autoModeOff, true);
                });
            }

            test('endpointUnreachable keeps Auto: OFF and only re-runs the removal', async () => {
                await handleProxyTestComplete(context, startup(), unreachable.make(primary));

                assert.strictEqual(enableCalls().length, 0);
                assert.strictEqual(state.autoModeOff, true);
            });

            test('a test of another endpoint changes nothing, even with a generation stamp', async () => {
                // The verdict belongs to the endpoint the test reached. The
                // proxyChanged event that follows owns a new endpoint; a commit
                // here would make that event stale and drop it.
                const startedGeneration = captureLogicalGeneration(state);
                const before = { ...state };

                await handleProxyTestComplete(context, startup(), { ...success.make(other), startedGeneration });

                sinon.assert.notCalled(saveStateStub);
                sinon.assert.notCalled(applyProxySettingsStub);
                assert.deepStrictEqual(state, before);
            });

            test('a 407 while Auto is on changes nothing', async () => {
                state = offState({
                    autoModeOff: false,
                    proxyReachable: true,
                    gitConfigured: true,
                    npmConfigured: true,
                    vscodeConfigured: true
                });

                await handleProxyTestComplete(context, startup(), authRequired.make(primary));

                sinon.assert.notCalled(applyProxySettingsStub);
                assert.strictEqual(state.autoModeOff, false);
            });

            test('a toggle committed before the recovery apply drops the apply', async () => {
                afterFirstCommit(committed => ({ ...committed, mode: ProxyMode.Off }));

                await handleProxyTestComplete(context, startup(), success.make(primary));

                sinon.assert.notCalled(applyProxySettingsStub);
                assert.ok(!autoModeOffPublishedBeforeApply());
            });

            test('a detection that moved to another endpoint before the recovery apply drops the apply', async () => {
                afterFirstCommit(committed => ({ ...committed, autoProxyUrl: other }));

                await handleProxyTestComplete(context, startup(), success.make(primary));

                sinon.assert.notCalled(applyProxySettingsStub);
                assert.ok(!autoModeOffPublishedBeforeApply());
            });

            test('Auto: OFF set again before the recovery apply drops the apply', async () => {
                afterFirstCommit(committed => ({ ...committed, autoModeOff: true }));

                await handleProxyTestComplete(context, startup(), success.make(primary));

                sinon.assert.notCalled(applyProxySettingsStub);
                assert.ok(!autoModeOffPublishedBeforeApply());
            });

            test('a toggle committed during the recovery apply is neither cleared nor published', async () => {
                applyProxySettingsStub.callsFake(async () => {
                    atApply.push({ ...state });
                    state = { ...state, mode: ProxyMode.Off, convergencePending: false };
                    return true;
                });

                await handleProxyTestComplete(context, startup(), success.make(primary));

                assert.strictEqual(state.mode, ProxyMode.Off);
                // The toggle owns that state; this handler publishes nothing.
                sinon.assert.notCalled(publishStateStub);
            });

            test('an alive test with no proxy to apply publishes at once, without a pending marker', async () => {
                // Auto: OFF with no proxy at all; nothing will apply and clear a marker.
                state = offState({ autoProxyUrl: undefined });
                const { proxyUrl: _proxyUrl, ...withoutUrl } = success.make(primary);

                await handleProxyTestComplete(context, startup(), withoutUrl as TestResult);

                sinon.assert.notCalled(applyProxySettingsStub);
                assert.strictEqual(state.autoModeOff, false);
                assert.notStrictEqual(state.convergencePending, true);
                sinon.assert.calledWith(publishStateStub, sinon.match({ autoModeOff: false, convergencePending: false }));
            });

            test('a recovery apply that throws leaves the state pending and publishes nothing', async () => {
                applyProxySettingsStub.callsFake(async () => {
                    atApply.push({ ...state });
                    throw new Error('apply failed');
                });

                await assert.rejects(handleProxyTestComplete(context, startup(), success.make(primary)), /apply failed/);

                assert.strictEqual(state.autoModeOff, false);
                assert.strictEqual(state.convergencePending, true, 'diagnostics and sync see that the apply never finished');
                sinon.assert.neverCalledWith(publishStateStub, sinon.match({ autoModeOff: false }));
            });

            test('with compare-and-set commits, an unreachable test removes the proxy after its own commit', async () => {
                // Before #97 the removal compared the state with the test's
                // start generation, which its own commit had just advanced, so
                // it never ran.
                state = autoOnState();
                useRevisionedStore();

                await handleProxyTestComplete(context, startup(), unreachable.make(primary));

                assert.strictEqual(enableCalls().length, 0);
                assert.strictEqual(removalCalls().length, 1);
                assert.strictEqual(state.autoModeOff, true);
            });

            test('with compare-and-set commits, an alive test recovers after its own commit', async () => {
                useRevisionedStore();

                await handleProxyTestComplete(context, startup(), success.make(primary));

                sinon.assert.calledOnceWithExactly(applyProxySettingsStub, primary, true, sinon.match({ silent: true }));
                assert.strictEqual(atApply[0].autoModeOff, false);
                assert.strictEqual(atApply[0].convergencePending, true);
                assert.strictEqual(state.convergencePending, false);
                assert.ok(!autoModeOffPublishedBeforeApply());
                sinon.assert.calledOnceWithExactly(publishStateStub, sinon.match({ autoModeOff: false, convergencePending: false }));
            });

            test('with compare-and-set commits, a re-enable committed before the removal keeps the proxy', async () => {
                // Mode, URL and endpoint still match; only the revision shows
                // that the state is no longer the one this test wrote.
                state = autoOnState();
                useRevisionedStore();
                publishStateStub.callsFake(async () => {
                    state = { ...state, autoModeOff: false, revision: (state.revision ?? 0) + 1 };
                });

                await handleProxyTestComplete(context, startup(), unreachable.make(primary));

                assert.strictEqual(removalCalls().length, 0);
                assert.strictEqual(state.autoModeOff, false);
            });
        });

        suite('a reachability flip', () => {
            test('a flip to reachable does not enable while Auto: OFF holds', async () => {
                await handleProxyStateChanged(context, { proxyUrl: primary, reachable: true, previousState: false });

                sinon.assert.notCalled(applyProxySettingsStub);
                assert.strictEqual(state.autoModeOff, true);
                assert.strictEqual(state.proxyReachable, true);
            });

            test('a flip to reachable while Auto is on re-applies as before', async () => {
                state = offState({ autoModeOff: false, gitConfigured: true, npmConfigured: true, vscodeConfigured: true });

                await handleProxyStateChanged(context, { proxyUrl: primary, reachable: true, previousState: false });

                sinon.assert.calledOnceWithExactly(applyProxySettingsStub, primary, true, sinon.match({ silent: true }));
                assert.strictEqual(state.autoModeOff, false);
            });

            test('an alive test after the flip was spent on an unknown one still recovers', async () => {
                // Monitor order: test complete, then the flip. The flip fires
                // once, on the unknown test; the later alive test brings none.
                await handleProxyTestComplete(context, startup(), timeoutBeforeConnect.make(primary));
                await handleProxyStateChanged(context, { proxyUrl: primary, reachable: true, previousState: false });
                sinon.assert.notCalled(applyProxySettingsStub);

                await handleProxyTestComplete(context, startup(), success.make(primary));

                sinon.assert.calledOnceWithExactly(applyProxySettingsStub, primary, true, sinon.match({ silent: true }));
                assert.strictEqual(state.autoModeOff, false);
            });
        });

        /**
         * #102: a monitor check runs its connection test, and any reachability
         * flip, before its own proxyChanged. When that proxyChanged changes the
         * endpoint's per-scheme URLs or bypass, a commit by the earlier events
         * advanced the revision, the event was dropped as stale, and the new
         * routing was never saved or applied. Those events now leave it to
         * proxyChanged, which carries the test result.
         */
        suite('a routing change left to proxyChanged (#102)', () => {
            const newRouting = detectionSplitRoutingIdentity(splitChange);
            /** The marker the monitor puts on the events of a check that reports proxyChanged. */
            const reported = (routing = newRouting): ReportedProxyChange => ({
                startedGeneration: captureLogicalGeneration(state),
                routing
            });
            /** The same marker from a check that started before another commit. */
            const reportedBeforeAnotherCommit = (): ReportedProxyChange => ({
                startedGeneration: { ...captureLogicalGeneration(state), revision: (state.revision ?? 0) - 1 },
                routing: newRouting
            });
            const inCheck = (testResult: TestResult, proxyChange: ReportedProxyChange): TestResult => ({
                ...testResult,
                startedGeneration: proxyChange.startedGeneration,
                proxyChange
            });
            /** The check's own proxyChanged event. */
            const reportedDetection = (testResult: TestResult, proxyChange: ReportedProxyChange) =>
                detection(primary, testResult, { ...splitChange, startedGeneration: proxyChange.startedGeneration });
            const flipToReachable = (proxyChange?: ReportedProxyChange) => ({
                proxyUrl: primary,
                reachable: true,
                previousState: false,
                ...(proxyChange ? { proxyChange } : {})
            });
            const autoOnUnreachable = () => offState({
                autoModeOff: false,
                gitConfigured: true,
                npmConfigured: true,
                vscodeConfigured: true
            });
            const assertNoMarkerPersisted = () => {
                assert.ok(state.lastTestResult, 'the test result is saved');
                assert.ok(!('proxyChange' in state.lastTestResult), 'the marker is not persisted');
                assert.ok(!('startedGeneration' in state.lastTestResult), 'the generation is not persisted');
            };

            test('an alive test leaves the recovery to proxyChanged, which applies the new routing', async () => {
                useRevisionedStore();
                const change = reported();
                const tested = inCheck(success.make(primary), change);
                const pending = { isPending: true };
                const before = { ...state };

                await handleProxyTestComplete(context, pending, tested);

                assert.deepStrictEqual(state, before, 'a commit here would make proxyChanged stale');
                sinon.assert.notCalled(applyProxySettingsStub);
                sinon.assert.notCalled(publishStateStub);
                assert.strictEqual(pending.isPending, false, 'the startup test still counts as completed');

                await handleProxyChanged(context, reportedDetection(tested, change));

                assert.strictEqual(enableCalls().length, 1);
                assert.strictEqual(atApply[0].autoModeOff, false);
                assert.strictEqual(atApply[0].autoHttpsProxyUrl, secure2);
                assert.strictEqual(state.autoModeOff, false);
                assert.strictEqual(state.autoHttpsProxyUrl, secure2);
                assertNoMarkerPersisted();
            });

            test('an unreachable test leaves the removal to proxyChanged, which saves the new routing', async () => {
                state = autoOnState();
                useRevisionedStore();
                const change = reported();
                const tested = inCheck(unreachable.make(primary), change);
                const before = { ...state };

                await handleProxyTestComplete(context, startup(), tested);

                assert.deepStrictEqual(state, before);
                sinon.assert.notCalled(applyProxySettingsStub);

                await handleProxyChanged(context, reportedDetection(tested, change));

                assert.strictEqual(enableCalls().length, 0);
                assert.strictEqual(removalCalls().length, 1, 'one removal, by proxyChanged');
                assert.strictEqual(state.autoModeOff, true);
                assert.strictEqual(state.autoHttpsProxyUrl, secure2, 'saved for the recovery to apply');
            });

            test('an unknown test under Auto: OFF leaves the save to proxyChanged, which refreshes the status bar', async () => {
                useRevisionedStore();
                const change = reported();
                const tested = inCheck(dnsFailure.make(primary), change);

                await handleProxyTestComplete(context, startup(), tested);
                await handleProxyChanged(context, reportedDetection(tested, change));

                sinon.assert.notCalled(applyProxySettingsStub);
                assert.strictEqual(state.autoModeOff, true);
                assert.strictEqual(state.autoHttpsProxyUrl, secure2);
                assert.strictEqual(state.lastTestResult?.failureKind, 'dns');
                assertNoMarkerPersisted();
                sinon.assert.calledWith(updateStatusBarStub, sinon.match({ autoModeOff: true, autoHttpsProxyUrl: secure2 }));
            });

            test('a test from a check that started before another commit is applied as before', async () => {
                // That check's proxyChanged is stale and will be dropped, so
                // nothing else would carry the verdict.
                useRevisionedStore();

                await handleProxyTestComplete(context, startup(), {
                    ...success.make(primary),
                    startedGeneration: captureLogicalGeneration(state),
                    proxyChange: reportedBeforeAnotherCommit()
                });

                sinon.assert.calledOnceWithExactly(applyProxySettingsStub, primary, true, sinon.match({ silent: true }));
                assert.strictEqual(state.autoModeOff, false);
                assertNoMarkerPersisted();
            });

            test('a test from a check that keeps the saved routing is applied as before', async () => {
                // For example a check that reports only a respelled URL.
                state = offState({ autoProxyKind: 'perSchemeProxy', autoHttpProxyUrl: primary, autoHttpsProxyUrl: secure2 });
                useRevisionedStore();
                assert.strictEqual(splitRoutingIdentity(state), newRouting, 'precondition: the routing is already saved');

                await handleProxyTestComplete(context, startup(), inCheck(success.make(primary), reported()));

                sinon.assert.calledOnceWithExactly(applyProxySettingsStub, primary, true, sinon.match({ silent: true }));
                assert.strictEqual(state.autoModeOff, false);
            });

            test('a reachability flip leaves the re-apply to proxyChanged', async () => {
                state = autoOnUnreachable();
                useRevisionedStore();
                const before = { ...state };

                await handleProxyStateChanged(context, flipToReachable(reported()));

                assert.deepStrictEqual(state, before);
                sinon.assert.notCalled(applyProxySettingsStub);
            });

            test('a reachability flip from a check that started before another commit re-applies as before', async () => {
                state = autoOnUnreachable();
                useRevisionedStore();

                await handleProxyStateChanged(context, flipToReachable(reportedBeforeAnotherCommit()));

                sinon.assert.calledOnceWithExactly(applyProxySettingsStub, primary, true, sinon.match({ silent: true }));
            });

            test('a reachability flip from a check that keeps the saved routing re-applies as before', async () => {
                state = autoOnUnreachable();
                useRevisionedStore();

                await handleProxyStateChanged(context, flipToReachable(reported(splitRoutingIdentity(state))));

                sinon.assert.calledOnceWithExactly(applyProxySettingsStub, primary, true, sinon.match({ silent: true }));
            });

            test('a toggle committed between the test and proxyChanged owns the state; nothing enables', async () => {
                // Residual risk: the verdict is lost with the dropped event,
                // and the toggle decides what is applied.
                useRevisionedStore();
                const change = reported();
                const tested = inCheck(success.make(primary), change);

                await handleProxyTestComplete(context, startup(), tested);
                state = { ...state, mode: ProxyMode.Off, revision: (state.revision ?? 0) + 1 };
                await handleProxyChanged(context, reportedDetection(tested, change));

                sinon.assert.notCalled(applyProxySettingsStub);
                assert.strictEqual(state.mode, ProxyMode.Off);
            });
        });

        test('no detection enables under Auto: OFF, and Auto: OFF follows the verdict table', async () => {
            const expectedOff = (wasOff: boolean, sameEndpoint: boolean, verdict?: Variant['verdict']): boolean => {
                if (verdict === 'unreachable') {
                    return true;
                }
                if (verdict === 'alive') {
                    return false;
                }
                return sameEndpoint && wasOff;
            };

            for (const wasOff of [true, false]) {
                for (const previous of [primary, undefined]) {
                    for (const detected of [primary, primaryRespelled, other]) {
                        for (const variant of [undefined, ...variants]) {
                            for (const split of [false, true]) {
                                const label = `[off=${wasOff} prev=${previous} det=${detected} test=${variant?.name ?? 'none'} split=${split}]`;
                                state = offState({
                                    autoProxyUrl: previous,
                                    autoModeOff: wasOff,
                                    gitConfigured: !wasOff,
                                    npmConfigured: !wasOff,
                                    vscodeConfigured: !wasOff
                                });
                                atApply = [];
                                applyProxySettingsStub.resetHistory();

                                await handleProxyChanged(context, detection(detected, variant?.make(detected), split ? splitChange : {}));

                                assertNothingEnabledUnderAutoOff(label);
                                const sameEndpoint = proxyUrlIdentity(previous) === proxyUrlIdentity(detected);
                                assert.strictEqual(state.autoModeOff, expectedOff(wasOff, sameEndpoint, variant?.verdict), label);
                                if (wasOff && state.autoModeOff === false) {
                                    assert.strictEqual(enableCalls().length, 1, `${label} leaving Auto: OFF must apply`);
                                }
                            }
                        }
                    }
                }
            }
        });
    });
});
