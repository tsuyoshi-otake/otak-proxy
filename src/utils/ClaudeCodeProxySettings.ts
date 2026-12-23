import { promises as fs } from 'fs';
import * as path from 'path';
import { toPublicProxyHref } from './ProxyUrlIdentity';

/** Environment variables from one source. A later source overrides an earlier one. */
export type EnvironmentLayer = Readonly<Record<string, string | undefined>>;

/** What otak-proxy needs from Claude Code's user settings; it never writes them. */
export interface ClaudeCodeSettings {
    exists: boolean;
    /** Where the values go: in `env`, in a file without it, or in a file that is still empty. */
    pasteInto: 'env' | 'settings' | 'emptyFile';
    /** Other entries follow the pasted ones. */
    needsComma: boolean;
    /** The text values of `env`, which Claude Code applies to running sessions as well. */
    env: EnvironmentLayer;
}

const LOOPBACK = 'localhost,127.0.0.1,::1';
/** The order in which Claude Code looks for its proxy. */
const PROXY_VARIABLES = ['https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY'];

export function claudeCodeSettingsFile(layers: readonly EnvironmentLayer[], homeDirectory: string): string {
    const directory = layers.map(layer => layer.CLAUDE_CONFIG_DIR).filter(value => value !== undefined).at(-1);
    return path.join(directory || path.join(homeDirectory, '.claude'), 'settings.json');
}

/**
 * Never rejects and reports no error: the message of a JSON error quotes the
 * file, which can hold tokens.
 */
export async function readClaudeCodeSettings(file: string): Promise<ClaudeCodeSettings> {
    let text: string;
    try {
        text = (await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, '');
    } catch (error) {
        const exists = (error as NodeJS.ErrnoException).code !== 'ENOENT';
        return { exists, pasteInto: exists ? 'settings' : 'emptyFile', needsComma: exists, env: {} };
    }
    let settings: Record<string, unknown> | undefined;
    try {
        settings = asObject(JSON.parse(text));
    } catch {
        settings = undefined;
    }
    const env = asObject(settings?.env);
    return {
        exists: true,
        pasteInto: env ? 'env' : text.trim() === '' ? 'emptyFile' : 'settings',
        needsComma: Object.keys(env ?? settings ?? { unreadable: true }).length > 0,
        env: Object.fromEntries(Object.entries(env ?? {})
            .filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
    };
}

/** The proxy for HTTPS requests, without credentials; `''` for a direct connection. */
export function effectiveClaudeCodeProxy(layers: readonly EnvironmentLayer[], platform: NodeJS.Platform): string {
    const variables = mergeProxyVariables(layers, platform);
    const proxy = PROXY_VARIABLES.map(name => variables.get(name)).find(Boolean);
    return toPublicProxyHref(proxy ?? '') ?? '';
}

/**
 * The text to paste right after the opening brace of `env`, or of the file when
 * it has no `env`. Off needs empty values: without the variables a running
 * session stays on the proxy it had.
 */
export function proxyEnvSnippet({ httpUrl, httpsUrl, settings, layers, platform }: {
    httpUrl: string;
    httpsUrl: string;
    settings: ClaudeCodeSettings;
    layers: readonly EnvironmentLayer[];
    platform: NodeJS.Platform;
}): string {
    const variables = mergeProxyVariables(layers, platform);
    const values: Record<string, string> = {
        HTTP_PROXY: withoutCredentials(httpUrl),
        HTTPS_PROXY: withoutCredentials(httpsUrl)
    };
    for (const name of ['HTTP_PROXY', 'HTTPS_PROXY']) {
        if (variables.has(name.toLowerCase())) {
            values[name.toLowerCase()] = values[name];
        }
    }
    if ((httpUrl || httpsUrl) && !variables.get('NO_PROXY') && !variables.get('no_proxy')) {
        // Otherwise requests to an MCP server on this computer go to the proxy.
        values.NO_PROXY = LOOPBACK;
    }
    const lines = Object.entries(values)
        .map(([name, value]) => `\n    ${JSON.stringify(name)}: ${JSON.stringify(value)}`).join(',');
    const block = `\n  "env": {${lines}\n  }`;
    if (settings.pasteInto === 'emptyFile') {
        return `{${block}\n}\n`;
    }
    return (settings.pasteInto === 'env' ? lines : block) + (settings.needsComma ? ',' : '');
}

function mergeProxyVariables(layers: readonly EnvironmentLayer[], platform: NodeJS.Platform): Map<string, string> {
    const merged = new Map<string, string>();
    for (const [name, value] of layers.flatMap(layer => Object.entries(layer))) {
        if (value !== undefined && /^(https?|no)_proxy$/i.test(name)) {
            // Windows has one variable for every spelling of a name.
            merged.set(platform === 'win32' ? name.toUpperCase() : name, value);
        }
    }
    return merged;
}

/** Credentials never reach the clipboard; the placeholder shows where they belong. */
function withoutCredentials(url: string): string {
    const href = toPublicProxyHref(url);
    if (href === undefined) {
        return '';
    }
    const { protocol, host } = new URL(href);
    const hasCredentials = /^[^/]*\/\/[^/?#]*@/.test(url.trim());
    return `${protocol}//${hasCredentials ? 'USER:PASSWORD@' : ''}${host}`;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? value as Record<string, unknown>
        : undefined;
}
