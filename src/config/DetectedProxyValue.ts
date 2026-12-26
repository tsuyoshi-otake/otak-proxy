import type { AppliedProxySource, ProxyState } from '../core/types';
import type { ProxyValueKind } from '../core/v3Types';
import { withStoredCredentials } from '../utils/ProxyStateSanitizer';
import type { DetectionSource, ProxyDetectionWithSource } from './SystemProxyDetector';

/**
 * Builds a detection result that keeps HTTP and HTTPS distinct.
 * A single `proxyUrl` is only a display/primary value — never a claim that
 * split routing was collapsed successfully.
 */
export function buildDetectedProxyValue(input: {
    http?: string | null;
    https?: string | null;
    bypass?: string | null;
    source: DetectionSource;
}): ProxyDetectionWithSource {
    const httpUrl = normalizeProxyEndpoint(input.http);
    const httpsUrl = normalizeProxyEndpoint(input.https);
    const bypass = normalizeOptional(input.bypass);

    if (!httpUrl && !httpsUrl) {
        return {
            proxyUrl: null,
            source: null,
            kind: 'direct',
            capability: 'supported',
            bypass
        };
    }

    // Windows expands bare servers into both fields while parsing. Just one
    // field here therefore means an explicit per-protocol restriction (#193).
    if (input.source === 'windows' && (!httpUrl || !httpsUrl)) {
        return unknownDetection();
    }

    if (!httpUrl || !httpsUrl || httpUrl === httpsUrl) {
        const proxyUrl = httpUrl ?? httpsUrl!;
        return {
            proxyUrl,
            source: input.source,
            kind: 'singleProxy',
            capability: 'supported',
            httpUrl: httpUrl ?? (httpsUrl === proxyUrl ? proxyUrl : undefined),
            httpsUrl: httpsUrl ?? (httpUrl === proxyUrl ? proxyUrl : undefined),
            bypass
        };
    }

    return {
        proxyUrl: httpUrl,
        source: input.source,
        kind: 'perSchemeProxy',
        capability: 'supported',
        httpUrl,
        httpsUrl,
        bypass
    };
}

/**
 * The query itself failed, so nothing is known about the system proxy. Distinct
 * from a successful "no proxy" (kind `direct`): consumers keep the last known
 * value on `unknown` instead of clearing it.
 */
export function unknownDetection(): ProxyDetectionWithSource {
    return { proxyUrl: null, source: null, kind: 'unknown' };
}

export function isPerSchemeProxy(kind: ProxyValueKind | undefined, httpUrl?: string, httpsUrl?: string): boolean {
    return kind === 'perSchemeProxy' && Boolean(httpUrl && httpsUrl && httpUrl !== httpsUrl);
}

export function normalizeProxyEndpoint(value?: string | null): string | undefined {
    const trimmed = normalizeOptional(value);
    if (!trimmed) {
        return undefined;
    }
    return hasUrlScheme(trimmed) ? trimmed : `http://${trimmed}`;
}

function normalizeOptional(value?: string | null): string | undefined {
    const trimmed = value?.trim();
    return trimmed ? trimmed : undefined;
}

function hasUrlScheme(value: string): boolean {
    return /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value);
}

export function assignDetectedProxyToState(state: ProxyState, detected: ProxyDetectionWithSource): void {
    state.autoProxyUrl = detected.proxyUrl ?? undefined;
    state.autoProxyKind = detected.kind;
    state.autoHttpProxyUrl = detected.httpUrl;
    state.autoHttpsProxyUrl = detected.httpsUrl;
    state.detectedBypass = detected.bypass;
    state.lastDetectionSource = (detected.source ?? undefined) as AppliedProxySource | undefined;
}

export function clearDetectedSplitFields(state: ProxyState): void {
    state.autoProxyKind = undefined;
    state.autoHttpProxyUrl = undefined;
    state.autoHttpsProxyUrl = undefined;
    state.detectedBypass = undefined;
}

/** The split fields, as a detection result or the committed state carries them. */
export interface SplitRoutingFields {
    kind?: ProxyValueKind;
    httpUrl?: string;
    httpsUrl?: string;
    bypass?: string;
}

/** The split fields that change routing, or undefined when apply ignores them. */
function routingSplit(fields: SplitRoutingFields): SplitRoutingFields | undefined {
    if (!isPerSchemeProxy(fields.kind, fields.httpUrl, fields.httpsUrl) && !fields.bypass) {
        return undefined;
    }
    return {
        kind: fields.kind,
        httpUrl: fields.httpUrl,
        httpsUrl: fields.httpsUrl,
        bypass: fields.bypass
    };
}

export function splitApplyOptionsFromState(state: ProxyState): SplitRoutingFields | undefined {
    return routingSplit({
        kind: state.autoProxyKind,
        httpUrl: state.autoHttpProxyUrl,
        httpsUrl: state.autoHttpsProxyUrl,
        bypass: state.detectedBypass
    });
}

/**
 * What a detection's split fields change about routing, as a comparable
 * string. Fields that apply ignores (a single proxy's own http/https copies)
 * do not count, so an unchanged detection does not trigger a needless apply.
 */
export function detectionSplitRoutingIdentity(detection: SplitRoutingFields): string {
    return JSON.stringify(routingSplit(detection) ?? null);
}

/** {@link detectionSplitRoutingIdentity} for the split fields committed in state. */
export function splitRoutingIdentity(state: ProxyState): string {
    return JSON.stringify(splitApplyOptionsFromState(state) ?? null);
}

function urlWithStoredCredentials(url: string | undefined, stored: ProxyState): string | undefined {
    return url && withStoredCredentials(url, stored);
}

/**
 * `state` with the credentials `stored` holds for the addresses its detected
 * URLs name (#180). For comparing a state that adopted a detection with a
 * hydrated one: a detection without credentials says nothing about them, so
 * they are no difference. The detected URLs are still saved as detected.
 */
export function withStoredDetectionCredentials(state: ProxyState, stored: ProxyState): ProxyState {
    return {
        ...state,
        autoProxyUrl: urlWithStoredCredentials(state.autoProxyUrl, stored),
        autoHttpProxyUrl: urlWithStoredCredentials(state.autoHttpProxyUrl, stored),
        autoHttpsProxyUrl: urlWithStoredCredentials(state.autoHttpsProxyUrl, stored)
    };
}

/** Whether the hydrated `state` already routes the way `detection` does. */
export function stateHoldsRouting(state: ProxyState, detection: SplitRoutingFields): boolean {
    return splitRoutingIdentity(state) === detectionSplitRoutingIdentity({
        ...detection,
        httpUrl: urlWithStoredCredentials(detection.httpUrl, state),
        httpsUrl: urlWithStoredCredentials(detection.httpsUrl, state)
    });
}
