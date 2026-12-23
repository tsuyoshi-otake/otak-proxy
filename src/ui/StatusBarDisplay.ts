import { ProxyActivity, ProxyMode, ProxyState } from '../core/types';
import { unsupportedAutoConfigKindLabel } from '../diagnostics/unsupportedAutoConfig';
import { deriveRuntimeApplyStateFromProxyState } from '../core/v3Types';
import { I18nManager } from '../i18n/I18nManager';
import { InputSanitizer } from '../validation/InputSanitizer';
import { sameProxyEndpoint } from '../utils/ProxyUrlIdentity';

export interface StatusBarDisplay {
    text: string;
    statusText: string;
}

export function getActivityDisplay(activity: ProxyActivity, i18n: I18nManager): StatusBarDisplay {
    const statusText = activity.kind === 'retrying'
        ? i18n.t('statusbar.retrying', { attempt: String(activity.attempt), total: String(activity.total) })
        : i18n.t(`statusbar.${activity.kind}`);
    return { text: `$(sync~spin) ${statusText}`, statusText };
}

/** Users choose On or Off (#182); Auto and Manual are internal names for On. */
export function getOnOffLabel(mode: ProxyMode, i18n: I18nManager): string {
    return i18n.t(mode === ProxyMode.Off ? 'statusbar.modeOff' : 'statusbar.modeOn');
}

export function getStatusBarDisplay(
    state: ProxyState,
    showUrl: boolean,
    i18n: I18nManager,
    sanitizer: InputSanitizer
): StatusBarDisplay {
    const activeUrl = getActiveProxyUrl(state);

    let display: StatusBarDisplay;
    switch (state.mode) {
        case ProxyMode.Auto:
            display = getAutoDisplay(state, activeUrl, showUrl, i18n, sanitizer);
            break;
        case ProxyMode.Manual:
            display = getManualDisplay(activeUrl, showUrl, i18n, sanitizer);
            break;
        case ProxyMode.Off:
        default:
            display = getOffDisplay(state, i18n);
            break;
    }

    if (!hasConvergenceFailure(state)) {
        return display;
    }

    return {
        text: display.text.replace(/^\$\([^)]+\)/, '$(warning)'),
        statusText: state.lastError ? `${display.statusText}\n${state.lastError}` : display.statusText
    };
}

/**
 * Off, unless the last Off kept a value it could not verify as its own: that
 * is a warning (not the failure display) until the next apply or Off rewrites
 * the outcomes. Only this branch reads the outcome; in Auto a leftover one
 * belongs to a previous Off and must not repaint the icon.
 */
function getOffDisplay(state: ProxyState, i18n: I18nManager): StatusBarDisplay {
    if (Object.values(state.targetOutcomes ?? {}).some(outcome => outcome === 'ownershipUnverified')) {
        return {
            text: `$(warning) ${i18n.t('statusbar.proxyOff')}`,
            statusText: i18n.t('statusbar.tooltip.proxyOffUnverified')
        };
    }
    return {
        text: `$(circle-slash) ${i18n.t('statusbar.proxyOff')}`,
        statusText: i18n.t('statusbar.tooltip.proxyDisabled')
    };
}

function hasConvergenceFailure(state: ProxyState): boolean {
    return Boolean(
        state.applyBlocked ||
        state.lastError ||
        Object.values(state.targetOutcomes ?? {}).some(outcome => outcome === 'failed')
    );
}

function isApplyBlocked(state: ProxyState): boolean {
    return Boolean(state.applyBlocked) || deriveRuntimeApplyStateFromProxyState(state) === 'awaitingUser';
}

export function getUrlDisplay(
    url: string,
    showUrl: boolean,
    i18n: I18nManager,
    sanitizer: InputSanitizer
): string {
    return showUrl ? sanitizer.maskPassword(url) : i18n.t('statusbar.urlHidden');
}

/**
 * On with an address. The bar says only On and the URL (#182); whether the
 * address is the system proxy or the fallback is told in the tooltip.
 */
function getOnText(url: string, showUrl: boolean, i18n: I18nManager, sanitizer: InputSanitizer): string {
    return showUrl
        ? i18n.t('statusbar.autoWithUrl', { url: getUrlDisplay(url, showUrl, i18n, sanitizer) })
        : i18n.t('statusbar.proxyOn');
}

function getAutoDisplay(
    state: ProxyState,
    activeUrl: string,
    showUrl: boolean,
    i18n: I18nManager,
    sanitizer: InputSanitizer
): StatusBarDisplay {
    if (state.autoModeOff) {
        return {
            text: `$(clock) ${i18n.t('statusbar.autoOff')}`,
            statusText: i18n.t('statusbar.tooltip.autoOff')
        };
    }

    if (isApplyBlocked(state)) {
        return {
            text: `$(warning) ${i18n.t('statusbar.autoApplyBlocked')}`,
            statusText: i18n.t('statusbar.tooltip.autoApplyBlocked')
        };
    }

    const unsupportedKind = state.lastDetectionCapability === 'unsupported' &&
        (state.lastDetectionKind === 'pac' || state.lastDetectionKind === 'wpad')
        ? unsupportedAutoConfigKindLabel(state.lastDetectionKind)
        : undefined;

    if (state.usingFallbackProxy && state.fallbackProxyUrl) {
        const fallbackDisplay = getUrlDisplay(state.fallbackProxyUrl, showUrl, i18n, sanitizer);
        const onText = getOnText(state.fallbackProxyUrl, showUrl, i18n, sanitizer);
        if (unsupportedKind) {
            return {
                text: `$(plug) ${onText}`,
                statusText: i18n.t('statusbar.tooltip.autoFallbackIgnoringAutoConfig', { kind: unsupportedKind, url: fallbackDisplay })
            };
        }
        return {
            text: `${autoIcon(state, state.fallbackProxyUrl, '$(plug)')} ${onText}`,
            statusText: i18n.t('statusbar.tooltip.autoFallback', { url: fallbackDisplay })
        };
    }

    if (unsupportedKind) {
        return {
            text: `$(warning) ${i18n.t('statusbar.autoUnsupported', { kind: unsupportedKind })}`,
            statusText: i18n.t('statusbar.tooltip.autoUnsupported', { kind: unsupportedKind })
        };
    }

    if (activeUrl) {
        const urlDisplay = getUrlDisplay(activeUrl, showUrl, i18n, sanitizer);
        return {
            text: `${autoIcon(state, activeUrl, '$(sync)')} ${getOnText(activeUrl, showUrl, i18n, sanitizer)}`,
            statusText: i18n.t('statusbar.tooltip.autoModeUsing', { url: urlDisplay })
        };
    }

    return {
        text: `$(sync) ${i18n.t('statusbar.autoNoProxy')}`,
        statusText: i18n.t('statusbar.tooltip.autoModeNoProxy')
    };
}

function autoIcon(state: ProxyState, url: string, unverifiedIcon: string): string {
    // A reachable proxy can still reject CONNECT. Only a successful test of
    // this endpoint merits a check mark, and never during a pending apply.
    const test = state.lastTestResult;
    return !state.convergencePending && state.proxyReachable && test?.success &&
        sameProxyEndpoint(test.proxyUrl, url) ? '$(check)' : unverifiedIcon;
}

function getManualDisplay(
    activeUrl: string,
    showUrl: boolean,
    i18n: I18nManager,
    sanitizer: InputSanitizer
): StatusBarDisplay {
    if (!activeUrl) {
        return {
            text: `$(plug) ${i18n.t('statusbar.manualNotConfigured')}`,
            statusText: i18n.t('statusbar.tooltip.manualModeNotConfigured')
        };
    }

    const urlDisplay = getUrlDisplay(activeUrl, showUrl, i18n, sanitizer);
    return {
        text: `$(plug) ${getOnText(activeUrl, showUrl, i18n, sanitizer)}`,
        statusText: i18n.t('statusbar.tooltip.manualModeUsing', { url: urlDisplay })
    };
}

function getActiveProxyUrl(state: ProxyState): string {
    switch (state.mode) {
        case ProxyMode.Auto:
            return state.autoProxyUrl || '';
        case ProxyMode.Manual:
            return state.manualProxyUrl || '';
        default:
            return '';
    }
}
