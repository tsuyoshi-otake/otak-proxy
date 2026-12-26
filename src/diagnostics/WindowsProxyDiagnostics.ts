import { execFile } from 'child_process';
import { promisify } from 'util';
import { ProxyIssue } from '../core/v3Types';
import { createUnsupportedAutoConfigIssue } from './unsupportedAutoConfig';
import { parseRegValue, dwordIsEnabled } from '../utils/WindowsRegistryValue';
import { readWinHttpProxy, parseWindowsProxyServer, usableWindowsRoutes, type WinHttpObservation } from '../config/WindowsProxySettings';
import { normalizeProxyForComparison, toPublicProxyHref } from '../utils/ProxyUrlIdentity';

export { extractWinHttpSettingsHex, parseWinHttpRegistryBinary, parseWinHttpShowProxy } from '../config/WindowsProxySettings';

const execFileAsync = promisify(execFile);

export type CommandRunner = (command: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;

export interface WindowsProxyObservation extends WinHttpObservation {
    winInetProxyEnable?: boolean;
    winInetProxyServer?: string;
    winInetAutoConfigUrl?: string;
    winInetProxyOverride?: string;
    winInetAutoDetect?: boolean;
}

const DEFAULT_RUNNER: CommandRunner = async (command, args) => execFileAsync(command, args, {
    timeout: 5000,
    encoding: 'utf8',
    windowsHide: true
});

function bypassEntries(value?: string | null): Set<string> {
    return new Set((value ?? '').toLowerCase().split(/[;\s]+/).filter(Boolean));
}

// A bare token@host has no URL scheme or password delimiter. Remove userinfo
// before caching observations, while detection keeps using the original data.
function publicServer(server: string): string {
    if (!server.includes('@')) {
        return server;
    }
    const routes = usableWindowsRoutes(server);
    if (!routes) {
        return '<redacted>';
    }
    const endpoints: string[] = [];
    for (const [scheme, endpoint] of Object.entries(routes)) {
        const href = toPublicProxyHref(endpoint);
        if (!href || new URL(href).origin !== href.replace(/\/$/, '')) {
            return '<redacted>';
        }
        endpoints.push(`${scheme}=${href}`);
    }
    return endpoints.join(';') || '<redacted>';
}

/** Compare active routes, ignoring userinfo, endpoint spelling and bypass order. */
function differentRoutes(observation: WindowsProxyObservation): boolean {
    if (!observation.winInetProxyEnable || !observation.winInetProxyServer || !observation.winHttpProxy) {
        return false;
    }
    const inet = parseWindowsProxyServer(observation.winInetProxyServer);
    const http = parseWindowsProxyServer(observation.winHttpProxy);
    const inetBypass = bypassEntries(observation.winInetProxyOverride);
    const httpBypass = bypassEntries(observation.winHttpBypass);
    return normalizeProxyForComparison(inet.http ?? '') !== normalizeProxyForComparison(http.http ?? '')
        || normalizeProxyForComparison(inet.https ?? '') !== normalizeProxyForComparison(http.https ?? '')
        || inetBypass.size !== httpBypass.size
        || [...inetBypass].some(entry => !httpBypass.has(entry));
}

function winHttpIssue(reason: 'unavailable' | 'parseUnavailable' | 'mismatch' | 'residual'): ProxyIssue {
    const id = `windows.winhttp.${reason}`;
    const failed = reason === 'unavailable' || reason === 'parseUnavailable';
    return {
        id,
        fingerprint: id,
        category: failed ? 'capabilityUnavailable' : 'externalOverride',
        impact: failed ? 'informational' : 'advisoryResidualRisk',
        targetId: 'windows.winhttp',
        targetHost: 'windowsHost',
        source: failed ? 'netsh' : 'windows',
        capability: reason === 'parseUnavailable' ? 'parseUnavailable' : failed ? 'unsupported' : 'readOnly',
        autoAction: 'none',
        userAction: 'showDetails',
        evidence: { reason }
    };
}

export class WindowsProxyDiagnostics {
    constructor(
        private readonly runner: CommandRunner = DEFAULT_RUNNER,
        // Injectable so the win32-only control flow can be exercised on any CI OS.
        private readonly platform: NodeJS.Platform = process.platform
    ) {}

    async observe(): Promise<WindowsProxyObservation> {
        if (this.platform !== 'win32') {
            return { winHttpParseStatus: 'unavailable' };
        }

        const [winHttp, winInet] = await Promise.all([
            readWinHttpProxy(this.runner),
            this.observeWinInet()
        ]);

        if (winHttp.winHttpProxy) {
            winHttp.winHttpProxy = publicServer(winHttp.winHttpProxy);
        }
        if (winHttp.winHttpBypass?.includes('@')) {
            winHttp.winHttpBypass = '<redacted>';
        }
        if (winInet.winInetProxyServer) {
            winInet.winInetProxyServer = publicServer(winInet.winInetProxyServer);
        }
        return { ...winHttp, ...winInet };
    }

    toIssues(observation: WindowsProxyObservation, proxyDisabled = false): ProxyIssue[] {
        const issues: ProxyIssue[] = [];
        if (observation.winHttpParseStatus !== 'parsed') {
            issues.push(winHttpIssue(observation.winHttpParseStatus));
        } else {
            if (differentRoutes(observation)) {
                issues.push(winHttpIssue('mismatch'));
            }
            if (proxyDisabled && observation.winHttpProxy) {
                issues.push(winHttpIssue('residual'));
            }
        }

        if (observation.winInetAutoConfigUrl) {
            issues.push(createUnsupportedAutoConfigIssue({
                id: 'windows.wininet.pac',
                targetId: 'windows.wininet',
                targetHost: 'windowsHost',
                source: 'registry',
                kind: 'pac',
                autoConfigUrl: observation.winInetAutoConfigUrl
            }));
        } else if (observation.winInetAutoDetect) {
            // Registry AutoDetect bit only — not a lab-confirmed WPAD effective path.
            issues.push(createUnsupportedAutoConfigIssue({
                id: 'windows.wininet.wpad',
                targetId: 'windows.wininet',
                targetHost: 'windowsHost',
                source: 'registry',
                kind: 'wpad',
                evidence: { observation: 'registry AutoDetect' }
            }));
        }

        return issues;
    }

    private async observeWinInet(): Promise<Partial<WindowsProxyObservation>> {
        // Query only the 5 values we need, individually, rather than dumping the
        // whole Internet Settings key with `/v *` — that key holds many unrelated
        // values which future debug logging of the raw output could expose (#16).
        const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
        const [proxyEnable, proxyServer, autoConfigUrl, proxyOverride, autoDetect] = await Promise.all([
            this.readWinInetValue(key, 'ProxyEnable'),
            this.readWinInetValue(key, 'ProxyServer'),
            this.readWinInetValue(key, 'AutoConfigURL'),
            this.readWinInetValue(key, 'ProxyOverride'),
            this.readWinInetValue(key, 'AutoDetect')
        ]);
        return {
            winInetProxyEnable: proxyEnable !== undefined ? dwordIsEnabled(proxyEnable) : undefined,
            winInetProxyServer: proxyServer,
            winInetAutoConfigUrl: autoConfigUrl?.includes('@') ? '<redacted>' : autoConfigUrl,
            winInetProxyOverride: proxyOverride?.includes('@') ? '<redacted>' : proxyOverride,
            winInetAutoDetect: autoDetect !== undefined ? dwordIsEnabled(autoDetect) : undefined
        };
    }

    private async readWinInetValue(key: string, name: string): Promise<string | undefined> {
        try {
            const { stdout } = await this.runner('reg', ['query', key, '/v', name]);
            return parseRegValue(stdout, name);
        } catch {
            // Value absent (reg exits non-zero) or reg unavailable.
            return undefined;
        }
    }
}
