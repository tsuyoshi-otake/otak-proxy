import * as assert from 'assert';
import { ProxyMode, ProxyState } from '../../core/types';
import { I18nManager } from '../../i18n/I18nManager';
import { getStatusBarDisplay } from '../../ui/StatusBarDisplay';
import { InputSanitizer } from '../../validation/InputSanitizer';

suite('StatusBarDisplay convergence states', () => {
    const i18n = I18nManager.getInstance();
    const sanitizer = new InputSanitizer();

    setup(() => i18n.initialize('en'));

    test('uses a stable Auto icon when no operation is in progress', () => {
        const display = getStatusBarDisplay({
            mode: ProxyMode.Auto,
            autoProxyUrl: 'http://proxy.example:8080'
        }, true, i18n, sanitizer);

        assert.ok(display.text.startsWith('$(sync)'));
        assert.ok(!display.text.includes('~spin'));
    });

    test('a check mark belongs to a verified active proxy only (#174)', () => {
        const url = 'http://proxy.example:8080';
        const verified: ProxyState = {
            mode: ProxyMode.Auto,
            autoProxyUrl: url,
            proxyReachable: true,
            lastTestResult: { success: true, testUrls: [], errors: [], proxyUrl: `${url}/` }
        };
        const display = (patch: Partial<ProxyState>) =>
            getStatusBarDisplay({ ...verified, ...patch }, false, i18n, sanitizer).text;
        assert.strictEqual(display({}), '$(check) Proxy: On');
        assert.ok(display({ usingFallbackProxy: true, fallbackProxyUrl: url }).startsWith('$(check)'));
        assert.ok(display({ autoProxyUrl: 'http://new.example:8888' }).startsWith('$(sync)'));
        assert.ok(display({ convergencePending: true }).startsWith('$(sync)'));
        assert.ok(display({ proxyReachable: undefined }).startsWith('$(sync)'));
        assert.ok(display({
            lastTestResult: { success: false, failureKind: 'authRequired', testUrls: [], errors: [], proxyUrl: url }
        }).startsWith('$(sync)'));
        assert.ok(display({ targetOutcomes: { npm: 'failed' } }).startsWith('$(warning)'));
        assert.strictEqual(display({ autoModeOff: true }), '$(clock) Proxy: On (waiting)');
    });

    test('every state reads On or Off, never Auto, Manual or a fallback (#182)', () => {
        const url = 'http://proxy.example:8080';
        const on: Array<Partial<ProxyState>> = [
            { autoProxyUrl: url },
            {},
            { usingFallbackProxy: true, fallbackProxyUrl: url },
            { usingFallbackProxy: true, fallbackProxyUrl: url, lastDetectionKind: 'pac', lastDetectionCapability: 'unsupported' },
            { lastDetectionKind: 'pac', lastDetectionCapability: 'unsupported' },
            { autoModeOff: true },
            { applyBlocked: 'credentialConsent' },
            { mode: ProxyMode.Manual, manualProxyUrl: url },
            { mode: ProxyMode.Manual }
        ];
        for (const patch of on) {
            for (const showUrl of [true, false]) {
                const { text, statusText } = getStatusBarDisplay({ mode: ProxyMode.Auto, ...patch }, showUrl, i18n, sanitizer);
                assert.match(text, /^\$\([a-z]+\) Proxy: On( \(.+\))?$/, JSON.stringify(patch));
                assert.doesNotMatch(`${text} ${statusText}`, /\bAuto\b|\bManual\b|Mode/, JSON.stringify(patch));
                assert.strictEqual(text.includes(url), showUrl && text.includes('http'), JSON.stringify(patch));
            }
        }
        assert.strictEqual(getStatusBarDisplay({ mode: ProxyMode.Off }, true, i18n, sanitizer).text, '$(circle-slash) Proxy: Off');
    });

    test('a fallback shows the same text as a system proxy; the tooltip tells them apart (#182)', () => {
        const url = 'http://proxy.example:8080';
        const show = (patch: Partial<ProxyState>, showUrl = true) =>
            getStatusBarDisplay({ mode: ProxyMode.Auto, autoProxyUrl: url, ...patch }, showUrl, i18n, sanitizer);
        const system = show({});
        const fallback = show({ usingFallbackProxy: true, fallbackProxyUrl: url });
        assert.strictEqual(system.text, `$(sync) Proxy: On (${url}/)`);
        assert.strictEqual(fallback.text, `$(plug) Proxy: On (${url}/)`);
        assert.notStrictEqual(system.statusText, fallback.statusText);
        assert.strictEqual(show({}, false).text, '$(sync) Proxy: On');
        assert.strictEqual(show({ usingFallbackProxy: true, fallbackProxyUrl: url }, false).text, '$(plug) Proxy: On');
    });

    test('does not expose a username-only token in text or tooltip', () => {
        const token = 'ghp_SECRETTOKEN123';
        const display = getStatusBarDisplay({
            mode: ProxyMode.Auto,
            autoProxyUrl: `http://${token}@proxy.example:8080`
        }, true, i18n, sanitizer);

        const serialized = JSON.stringify(display);
        assert.ok(!serialized.includes(token));
        assert.ok(serialized.includes('****'));
    });

    test('shows a warning icon for a failed Off convergence instead of false clean OFF', () => {
        const display = getStatusBarDisplay({
            mode: ProxyMode.Off,
            lastError: 'Git configuration failed',
            targetOutcomes: { git: 'failed' }
        }, true, i18n, sanitizer);

        assert.ok(display.text.startsWith('$(warning)'));
        assert.ok(display.statusText.includes('Git configuration failed'));
    });

    test('does not treat an intentionally preserved external proxy as a convergence failure', () => {
        const display = getStatusBarDisplay({
            mode: ProxyMode.Off,
            targetOutcomes: { git: 'preservedExternal' }
        }, true, i18n, sanitizer);

        assert.ok(display.text.startsWith('$(circle-slash)'));
    });

    test('does not show successful Auto when apply was blocked before any target write', () => {
        const display = getStatusBarDisplay({
            mode: ProxyMode.Auto,
            autoProxyUrl: 'http://proxy.example:8080',
            applyBlocked: 'untrustedWorkspace',
            lastError: 'Proxy settings were not changed because the workspace is untrusted.',
            targetOutcomes: {
                git: 'failed',
                vscode: 'failed',
                npm: 'failed',
                terminalEnv: 'failed'
            }
        }, true, i18n, sanitizer);

        assert.ok(display.text.startsWith('$(warning)'), `expected warning icon, got: ${display.text}`);
        assert.ok(!display.text.startsWith('$(sync)'), `must not show successful Auto: ${display.text}`);
        assert.ok(
            display.text.includes('blocked') || display.statusText.toLowerCase().includes('untrusted'),
            `must surface apply-blocked vs desired Auto: ${display.text} / ${display.statusText}`
        );
    });

    test('does not show a clean Off when disable was blocked', () => {
        const display = getStatusBarDisplay({
            mode: ProxyMode.Off,
            applyBlocked: 'untrustedWorkspace',
            lastError: 'Proxy settings were not changed because the workspace is untrusted.',
            targetOutcomes: {
                git: 'failed',
                vscode: 'failed',
                npm: 'failed',
                terminalEnv: 'failed'
            }
        }, true, i18n, sanitizer);

        assert.ok(display.text.startsWith('$(warning)'), `expected warning Off, got: ${display.text}`);
        assert.ok(!display.text.startsWith('$(circle-slash)'), `must not show clean Off: ${display.text}`);
    });

    test('Off with a kept unverifiable value shows a warning icon and says why', () => {
        const display = getStatusBarDisplay({
            mode: ProxyMode.Off,
            targetOutcomes: { git: 'ownershipUnverified' }
        }, true, i18n, sanitizer);

        assert.strictEqual(display.text, `$(warning) ${i18n.t('statusbar.proxyOff')}`);
        assert.strictEqual(display.statusText, i18n.t('statusbar.tooltip.proxyOffUnverified'));
        assert.notStrictEqual(display.statusText, i18n.t('statusbar.tooltip.proxyDisabled'));
    });

    test('Off with a kept unverifiable value does not add the failure text', () => {
        const display = getStatusBarDisplay({
            mode: ProxyMode.Off,
            targetOutcomes: { npm: 'ownershipUnverified', git: 'cleared' }
        }, true, i18n, sanitizer);

        assert.ok(!display.statusText.includes('\n'), display.statusText);
    });

    test('a leftover unverified outcome does not repaint Auto', () => {
        const display = getStatusBarDisplay({
            mode: ProxyMode.Auto,
            autoProxyUrl: 'http://proxy.example:8080',
            targetOutcomes: { git: 'ownershipUnverified' }
        }, true, i18n, sanitizer);

        assert.ok(display.text.startsWith('$(sync)'), display.text);
    });

    test('Auto waiting for credential consent shows the blocked warning', () => {
        const display = getStatusBarDisplay({
            mode: ProxyMode.Auto,
            autoProxyUrl: 'http://alice:s3cret@proxy.example:8080',
            applyBlocked: 'credentialConsent'
        }, true, i18n, sanitizer);

        assert.strictEqual(display.text, `$(warning) ${i18n.t('statusbar.autoApplyBlocked')}`);
        assert.ok(!JSON.stringify(display).includes('s3cret'));
    });
});
