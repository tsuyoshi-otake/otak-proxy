import * as assert from 'assert';
import { ProxyMode, ProxyState } from '../core/types';
import type { I18nManager } from '../i18n/I18nManager';
import { getStatusBarDisplay } from '../ui/StatusBarDisplay';
import { InputSanitizer } from '../validation/InputSanitizer';

function stubI18n(): I18nManager {
    const messages: Record<string, string> = {
        'statusbar.autoOff': 'On (waiting)',
        'statusbar.autoNoProxy': 'On (No system proxy)',
        'statusbar.autoUnsupported': 'On ({kind} unsupported)',
        'statusbar.autoWithUrl': 'On ({url})',
        'statusbar.proxyOn': 'On',
        'statusbar.tooltip.autoOff': 'auto off',
        'statusbar.tooltip.autoModeNoProxy': 'no proxy',
        'statusbar.tooltip.autoUnsupported': 'unsupported {kind}',
        'statusbar.tooltip.autoFallback': 'fallback {url}',
        'statusbar.tooltip.autoFallbackIgnoringAutoConfig': 'ignoring {kind} {url}'
    };
    return {
        t(key: string, params?: Record<string, string>): string {
            let text = messages[key] ?? key;
            for (const [name, value] of Object.entries(params ?? {})) {
                text = text.split(`{${name}}`).join(value);
            }
            return text;
        }
    } as I18nManager;
}

suite('StatusBarDisplay auto-config (#58)', () => {
    const i18n = stubI18n();
    const sanitizer = new InputSanitizer();

    test('unsupported PAC is not Off and not No system proxy', () => {
        const state: ProxyState = {
            mode: ProxyMode.Auto,
            lastDetectionKind: 'pac',
            lastDetectionCapability: 'unsupported',
            systemProxyDetected: true
        };

        const display = getStatusBarDisplay(state, true, i18n, sanitizer);
        assert.ok(display.text.includes('PAC unsupported'));
        assert.ok(!display.text.includes('waiting'));
        assert.ok(!display.text.includes('No system proxy'));
        assert.ok(display.text.startsWith('$(warning)'));
    });

    test('fallback that ignores PAC says so in the tooltip; the bar says only On and the URL (#182)', () => {
        const state: ProxyState = {
            mode: ProxyMode.Auto,
            usingFallbackProxy: true,
            fallbackProxyUrl: 'http://manual.example:3128',
            autoProxyUrl: 'http://manual.example:3128',
            lastDetectionKind: 'pac',
            lastDetectionCapability: 'unsupported'
        };

        const display = getStatusBarDisplay(state, true, i18n, sanitizer);
        assert.strictEqual(display.text, '$(plug) On (http://manual.example:3128/)');
        assert.strictEqual(display.statusText, 'ignoring PAC http://manual.example:3128/');
    });
});
