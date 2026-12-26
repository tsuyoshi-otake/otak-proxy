import { normalizeProxyEndpoint } from './DetectedProxyValue';
import { ProxyUrlValidator } from '../validation/ProxyUrlValidator';

export interface WindowsProxyServerParse {
    http?: string;
    https?: string;
}

// '=' is also legal in userinfo. Only a protocol prefix introduces a route.
const ROUTE_PREFIX = /^(?:https?|ftp|socks)=/i;

/**
 * `ProxyServer` is either one endpoint (`host:port`) or `scheme=endpoint`
 * parts; parts are separated by `;` or whitespace, and a trailing separator
 * is harmless. Several bare endpoints are not defined: the first one is used.
 */
export function parseWindowsProxyServer(proxyValue: string): WindowsProxyServerParse {
    const parts = proxyValue.split(/[;\s]+/).filter(part => part.length > 0);
    if (!parts.some(part => ROUTE_PREFIX.test(part))) {
        const url = normalizeProxyEndpoint(parts[0]);
        return url ? { http: url, https: url } : {};
    }

    const parsed: WindowsProxyServerParse = {};
    for (const part of parts) {
        const separator = part.indexOf('=');
        if (separator === -1) {
            continue;
        }
        const key = part.slice(0, separator).trim().toLowerCase();
        const url = normalizeProxyEndpoint(part.slice(separator + 1));
        if (!url) {
            continue;
        }
        if (key === 'http') {
            parsed.http = url;
        } else if (key === 'https') {
            parsed.https = url;
        }
    }
    return parsed;
}

export interface WinHttpObservation {
    winHttpProxy?: string | null;
    winHttpBypass?: string | null;
    winHttpParseStatus: 'parsed' | 'parseUnavailable' | 'unavailable';
}

const validator = new ProxyUrlValidator();

// An unusable named proxy is not evidence of direct access. Do not let a
// partial split configuration turn into a single proxy for both protocols.
export function usableWindowsRoutes(server: string): WindowsProxyServerParse | undefined {
    // A bare server cannot contain whitespace. In particular, never treat
    // the first word of malformed userinfo as a standalone proxy host.
    const parts = server.split(/[;\s]+/).filter(Boolean);
    if (parts.length > 1 && parts.some(part => !ROUTE_PREFIX.test(part) || part.endsWith('='))) {
        return undefined;
    }
    const { http, https } = parseWindowsProxyServer(server);
    // A single *bare* endpoint fills both fields. An explicit single-scheme
    // setting cannot be written faithfully by the two-state apply plan.
    if (!http || !https || !validator.validate(http).isValid || !validator.validate(https).isValid) {
        return undefined;
    }
    return { http, https };
}

/** Shared read-only path for platform detection and diagnostics. */
export async function readWinHttpProxy(
    run: (command: string, args: string[]) => Promise<{ stdout: string }>
): Promise<WinHttpObservation> {
    try {
        const { stdout } = await run('reg', [
            'query',
            'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\\Connections',
            '/v', 'WinHttpSettings'
        ]);
        const hex = extractWinHttpSettingsHex(stdout);
        const result = hex && parseWinHttpRegistryBinary(hex);
        if (result) {
            return result;
        }
    } catch {
        // The value can be absent even when netsh can report direct access.
    }
    try {
        const { stdout } = await run('netsh', ['winhttp', 'show', 'proxy']);
        return parseWinHttpShowProxy(stdout);
    } catch {
        return { winHttpParseStatus: 'unavailable' };
    }
}

/**
 * Extracts the raw hex payload of the `WinHttpSettings` REG_BINARY value from
 * `reg query` output. Returns undefined when the value is absent.
 */
export function extractWinHttpSettingsHex(regQueryStdout: string): string | undefined {
    const match = regQueryStdout.match(/^[ \t]*WinHttpSettings[ \t]+REG_BINARY[ \t]+([0-9A-Fa-f]+)[ \t]*$/im);
    return match?.[1];
}

/**
 * Parses the `WinHttpSettings` registry binary. This is the locale-independent
 * source of truth (unlike `netsh winhttp show proxy`, whose text is localized).
 *
 * Layout (little-endian): version(4) counter(4) flags(4)
 *   cchProxy(4) proxy[cchProxy] cchBypass(4) bypass[cchBypass]
 * flags 0x01 = direct access; the 0x02 bit is set when a named proxy is stored.
 * Never apply a stored endpoint unless the named-proxy bit is set.
 *
 * Returns undefined when the payload is too short or internally inconsistent, so
 * the caller can fall back to best-effort netsh parsing.
 */
export function parseWinHttpRegistryBinary(hex: string): WinHttpObservation | undefined {
    if (hex.length < 24 || hex.length % 2 !== 0 || /[^0-9a-fA-F]/.test(hex)) {
        // Need at least version + counter + flags (12 bytes) to be meaningful.
        return undefined;
    }
    const bytes = Buffer.from(hex, 'hex');
    const readDword = (offset: number): number | undefined =>
        offset + 4 <= bytes.length ? bytes.readUInt32LE(offset) : undefined;
    const readString = (offset: number, length: number): string | undefined => {
        if (length < 0 || offset + length > bytes.length) {
            return undefined;
        }
        // latin1 preserves every byte (ascii would strip the high bit); proxy
        // hosts are ASCII/punycode in practice, but fidelity is safer downstream.
        return bytes.toString('latin1', offset, offset + length);
    };

    let offset = 12; // skip version + counter + flags
    const cchProxy = readDword(offset);
    if (cchProxy === undefined) {
        return undefined;
    }
    offset += 4;
    let winHttpProxy: string | null = null;
    if (cchProxy > 0) {
        const proxy = readString(offset, cchProxy);
        if (proxy === undefined) {
            return undefined;
        }
        winHttpProxy = proxy;
        offset += cchProxy;
    }

    // A well-formed WinHttpSettings always carries the bypass-length DWORD (even
    // 0). Its absence means the payload is truncated, so reject it and let the
    // caller fall back to netsh rather than mislabel garbage as 'parsed'.
    const cchBypass = readDword(offset);
    if (cchBypass === undefined) {
        return undefined;
    }
    offset += 4;
    let winHttpBypass: string | null = null;
    if (cchBypass > 0) {
        const bypass = readString(offset, cchBypass);
        if (bypass === undefined) {
            return undefined;
        }
        winHttpBypass = bypass;
    }

    const flags = bytes.readUInt32LE(8);
    if (flags === 1 && !winHttpProxy) {
        return { winHttpProxy: null, winHttpBypass: null, winHttpParseStatus: 'parsed' };
    }
    if (!(flags & 2) || !winHttpProxy) {
        return undefined;
    }
    if (!usableWindowsRoutes(winHttpProxy)) {
        // A complete named setting is authoritative even when it cannot be
        // applied. A second observation must not turn a partial route into Off.
        return { winHttpParseStatus: 'parseUnavailable' };
    }
    return { winHttpProxy, winHttpBypass, winHttpParseStatus: 'parsed' };
}

export function parseWinHttpShowProxy(output: string): WinHttpObservation {
    const normalized = output.replace(/\r/g, '');
    if (/^[ \t]*(?:Direct access\b|直接アクセス|プロキシ サーバーなし|プロキシなし)/im.test(normalized)) {
        return { winHttpProxy: null, winHttpBypass: null, winHttpParseStatus: 'parsed' };
    }

    const proxy = normalized.match(/^[ \t]*(?:Proxy Server\(s\)|プロキシ サーバー)[ \t]*[:：](.*)$/im)?.[1].trim();
    const bypass = normalized.match(/^[ \t]*(?:Bypass List|バイパス一覧|バイパス リスト)[ \t]*[:：](.*)$/im)?.[1].trim();
    if (proxy && usableWindowsRoutes(proxy)) {
        return {
            winHttpProxy: proxy,
            winHttpBypass: bypass && !/^\((?:none|なし)\)$/i.test(bypass) ? bypass : null,
            winHttpParseStatus: 'parsed'
        };
    }

    return { winHttpProxy: undefined, winHttpBypass: undefined, winHttpParseStatus: 'parseUnavailable' };
}
