/**
 * A detected system proxy whose address has stored credentials (#180).
 *
 * The OS reports the proxy without credentials; `getState()` returns the same
 * address with the ones SecretStorage holds for it. The real handlers, the
 * real SystemProxyUpdateService, the real apply attempt (its credential gate)
 * and the real ProxyStateManager run here: only the detection, the connection
 * test and the writers of the external tools are stand-ins.
 */
import * as assert from 'assert';
import * as sinon from 'sinon';
import type { ProxyDetectionWithSource } from '../../config/SystemProxyDetector';
import { InitializerContext } from '../../core/ExtensionInitializerTypes';
import {
    handleProxyChanged,
    handleProxyStateChanged,
    handleProxyTestComplete
} from '../../core/ExtensionProxyEventHandlers';
import { captureLogicalGeneration } from '../../core/LogicalGeneration';
import type { ProxyApplyOptions } from '../../core/ProxyApplierTypes';
import { SystemProxyUpdateService } from '../../core/SystemProxyUpdateService';
import { ProxyMode, ProxyState } from '../../core/types';
import { ProxyDetectionResult } from '../../monitoring/ProxyMonitorTypes';
import { runProxyApplyAttempt } from '../../remediation/ProxyApplyAttempt';
import { TestResult } from '../../utils/ProxyUtils';
import * as DetectUtils from '../../utils/SystemProxyDetectionUtils';
import { InputSanitizer } from '../../validation/InputSanitizer';
import { createRealStateManager } from '../realProxyStateManager';

const DETECTED = 'http://proxy.corp.test:8080';
const WITH_CREDENTIALS = 'http://alice:s3cret@proxy.corp.test:8080';
const SECURE = 'http://secure.corp.test:8443';

interface Write {
    url: string;
    enabled: boolean;
    httpUrl?: string;
    httpsUrl?: string;
}

function single(proxyUrl: string): ProxyDetectionWithSource {
    return { proxyUrl, source: 'windows', kind: 'singleProxy', capability: 'supported', httpUrl: proxyUrl, httpsUrl: proxyUrl };
}

function perScheme(httpUrl: string, httpsUrl: string): ProxyDetectionWithSource {
    return { proxyUrl: httpUrl, source: 'windows', kind: 'perSchemeProxy', capability: 'supported', httpUrl, httpsUrl };
}

function monitorReport(detected: ProxyDetectionWithSource): ProxyDetectionResult {
    return { ...detected, timestamp: 1, success: true } as ProxyDetectionResult;
}

suite('System proxy with stored credentials (#180)', () => {
    let sandbox: sinon.SinonSandbox;

    setup(() => {
        sandbox = sinon.createSandbox();
    });

    teardown(() => {
        sandbox.restore();
    });

    /** One window in Auto, waiting without a system proxy unless `overrides` say otherwise. */
    async function openWindow(overrides: Partial<ProxyState> = {}) {
        const real = createRealStateManager();
        await real.manager.getState();
        await real.manager.saveState({
            mode: ProxyMode.Auto,
            manualProxyUrl: WITH_CREDENTIALS,
            autoModeOff: true,
            ...overrides
        });

        const writes: Write[] = [];
        const published: ProxyState[] = [];
        const notices: string[] = [];
        const context = {
            proxyStateManager: real.manager,
            publishProxyState: async (state: ProxyState) => { published.push(state); },
            applyProxySettings: async (url: string, enabled: boolean, options?: ProxyApplyOptions) => (await runProxyApplyAttempt(
                real.manager,
                async (writtenUrl, shouldEnable, plan) => {
                    writes.push({
                        url: writtenUrl,
                        enabled: shouldEnable,
                        ...(plan?.httpUrl ? { httpUrl: plan.httpUrl, httpsUrl: plan.httpsUrl } : {})
                    });
                    return {
                        success: true,
                        enabled: shouldEnable,
                        proxyUrl: writtenUrl,
                        results: { gitSuccess: true, vscodeSuccess: true, npmSuccess: true, terminalEnvSuccess: true },
                        errors: []
                    };
                },
                undefined,
                url,
                enabled,
                'autoDetection',
                options
            )).success,
            updateStatusBar: () => undefined,
            userNotifier: {
                showSuccess: (key: string, params?: { url?: string }) => { notices.push(`${key} ${params?.url ?? ''}`.trim()); },
                showWarning: (key: string) => { notices.push(key); }
            },
            sanitizer: new InputSanitizer()
        } as unknown as InitializerContext;

        return {
            context,
            manager: real.manager,
            writes,
            published,
            notices,
            service: new SystemProxyUpdateService(context, () => null)
        };
    }

    type Window = Awaited<ReturnType<typeof openWindow>>;

    async function assertConverged(window: Window): Promise<void> {
        const state = await window.manager.getState();
        assert.strictEqual(state.lastError, undefined, 'no false credential error');
        assert.ok(!state.convergencePending, 'the pending flag is cleared');
        assert.strictEqual(window.published.length > 0, true, 'the applied state is published');
        assert.ok(!window.published[window.published.length - 1].convergencePending);
    }

    /** Both paths that adopt a detection: the monitor's report and the service's own query. */
    const paths: Array<{ name: string; detect: (window: Window, detected: ProxyDetectionWithSource) => Promise<unknown> }> = [
        {
            name: 'monitor report',
            detect: (window, detected) => handleProxyChanged(window.context, monitorReport(detected))
        },
        {
            name: 'system proxy check',
            detect: (window, detected) => {
                sandbox.restore();
                sandbox.stub(DetectUtils, 'detectSystemProxySettingsWithSource').resolves(detected);
                return window.service.checkAndUpdateSystemProxy();
            }
        }
    ];

    for (const { name, detect } of paths) {
        suite(name, () => {
            test('a proxy that appears is applied with its stored credentials and converges', async () => {
                const window = await openWindow();

                await detect(window, single(DETECTED));

                assert.deepStrictEqual(window.writes, [{ url: WITH_CREDENTIALS, enabled: true }]);
                await assertConverged(window);
                assert.deepStrictEqual(window.notices, [`message.systemProxyChanged ${DETECTED}/`], 'announced once, without the secret');
            });

            test('credentials only SecretStorage still holds are used', async () => {
                const window = await openWindow({ manualProxyUrl: undefined, autoProxyUrl: WITH_CREDENTIALS });
                const { autoProxyUrl: _lost, ...withoutProxy } = await window.manager.getState();
                await window.manager.saveState({ ...withoutProxy, autoModeOff: true });
                assert.ok(!JSON.stringify(await window.manager.getState()).includes('s3cret'), 'precondition: no field names the address');

                await detect(window, single(DETECTED));

                assert.deepStrictEqual(window.writes, [{ url: WITH_CREDENTIALS, enabled: true }]);
                await assertConverged(window);
            });

            test('detecting the same proxy again writes and announces nothing', async () => {
                const window = await openWindow();
                await detect(window, single(DETECTED));
                window.writes.length = 0;
                window.notices.length = 0;

                await detect(window, single(DETECTED));

                assert.deepStrictEqual(window.writes, []);
                assert.deepStrictEqual(window.notices, []);
                await assertConverged(window);
            });

            test('per-scheme URLs get the credentials of their own address, once', async () => {
                const window = await openWindow();

                await detect(window, perScheme(SECURE, DETECTED));

                assert.deepStrictEqual(window.writes, [
                    { url: SECURE, enabled: true, httpUrl: SECURE, httpsUrl: WITH_CREDENTIALS }
                ]);
                await assertConverged(window);

                window.writes.length = 0;
                window.notices.length = 0;
                await detect(window, perScheme(SECURE, DETECTED));

                assert.deepStrictEqual(window.writes, []);
                assert.deepStrictEqual(window.notices, []);
            });

            test('a detected URL with its own new credentials is a change and is written as detected', async () => {
                const window = await openWindow({ manualProxyUrl: undefined, autoProxyUrl: WITH_CREDENTIALS, autoModeOff: false });
                const rotated = 'http://alice:rotated@proxy.corp.test:8080';

                await detect(window, single(rotated));

                assert.deepStrictEqual(window.writes, [{ url: rotated, enabled: true }]);
                await assertConverged(window);
            });

            test('control: without stored credentials the detected URL is written as is, once', async () => {
                const window = await openWindow({ manualProxyUrl: 'http://bob:pw@other.corp.test:3128' });

                await detect(window, single(DETECTED));
                await detect(window, single(DETECTED));

                assert.deepStrictEqual(window.writes, [{ url: DETECTED, enabled: true }]);
                await assertConverged(window);
            });
        });
    }

    test('a proxy that becomes reachable is applied with its stored credentials', async () => {
        const window = await openWindow({ autoProxyUrl: DETECTED, autoModeOff: false, proxyReachable: false });

        await handleProxyStateChanged(window.context, { proxyUrl: DETECTED, reachable: true, previousState: false });

        assert.deepStrictEqual(window.writes, [{ url: WITH_CREDENTIALS, enabled: true }]);
        await assertConverged(window);
    });

    test('a refused test is not left to a report that changes no routing (#102)', async () => {
        const window = await openWindow();
        const detected = perScheme(SECURE, DETECTED);
        await handleProxyChanged(window.context, monitorReport(detected));
        window.writes.length = 0;
        const startedGeneration = captureLogicalGeneration(await window.manager.getState());
        const refused = {
            success: false,
            testUrls: ['https://www.github.com'],
            errors: [{ url: 'https://www.github.com', message: 'connect ECONNREFUSED', failureKind: 'endpointUnreachable' }],
            proxyUrl: SECURE,
            timestamp: Date.now(),
            duration: 5,
            failureKind: 'endpointUnreachable',
            proxyEndpointOk: false,
            startedGeneration,
            proxyChange: { startedGeneration, routing: detected }
        } as unknown as TestResult;

        await handleProxyTestComplete(window.context, { isPending: false }, refused);
        await handleProxyChanged(window.context, {
            ...monitorReport(detected), startedGeneration, testResult: refused, proxyReachable: false
        } as ProxyDetectionResult);

        assert.strictEqual((await window.manager.getState()).autoModeOff, true);
        assert.deepStrictEqual(window.writes.map(write => write.enabled), [false], 'the dead proxy is removed, once');
    });
});
