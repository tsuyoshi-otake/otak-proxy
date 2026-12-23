import * as os from 'os';
import * as vscode from 'vscode';
import {
    claudeCodeSettingsFile, effectiveClaudeCodeProxy, EnvironmentLayer, proxyEnvSnippet, readClaudeCodeSettings
} from '../utils/ClaudeCodeProxySettings';
import { toPublicProxyHref } from '../utils/ProxyUrlIdentity';
import { ClaudeCodeProxyMonitor } from './ClaudeCodeProxyMonitor';
import { offerToolProxyAction, ToolProxyNotice, ToolProxyNoticeRecord, toolProxyNoticesEnabled } from './ToolProxyNotice';

const CLAUDE_CODE_EXTENSION_ID = 'anthropic.claude-code';

export interface ClaudeCodeProxyNotificationOptions {
    environment?: NodeJS.ProcessEnv;
    writeClipboard?: (text: string) => PromiseLike<void>;
}

/** Shows the notice of `ClaudeCodeProxyMonitor` and runs what its button says (#183). */
export function startClaudeCodeProxyNotification(
    storageDirectory: string,
    {
        environment = process.env,
        writeClipboard = text => vscode.env.clipboard.writeText(text)
    }: ClaudeCodeProxyNotificationOptions = {}
): ToolProxyNotice {
    const record = new ToolProxyNoticeRecord(storageDirectory, 'claude-code-checked-route.json');
    let written = { httpUrl: '', httpsUrl: '' };

    const readSettings = async () => {
        const inherited = [environment, extensionEnvironment()];
        const settingsFile = claudeCodeSettingsFile(inherited, os.homedir());
        const settings = await readClaudeCodeSettings(settingsFile);
        return { settingsFile, settings, layers: [...inherited, settings.env], platform: process.platform };
    };
    const copyValuesAndOpenSettings = async (): Promise<void> => {
        // Read again: the notice can stay open while the file or the proxy changes.
        const current = await readSettings();
        await writeClipboard(proxyEnvSnippet({ ...written, ...current }));
        const file = vscode.Uri.file(current.settingsFile);
        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(
            current.settings.exists ? file : file.with({ scheme: 'untitled' })
        ));
    };

    const monitor = new ClaudeCodeProxyMonitor({
        isExtensionActive: () => vscode.extensions.getExtension(CLAUDE_CODE_EXTENSION_ID)?.isActive === true,
        readProxy: async () => {
            const { layers, platform } = await readSettings();
            return effectiveClaudeCodeProxy(layers, platform);
        },
        loadRecord: async () => {
            const { route, lastProxy = '' } = await record.load();
            return route === undefined ? undefined : { route, lastProxy };
        },
        saveRecord: ({ route, lastProxy }) => record.save({ route, lastProxy }),
        canNotify: toolProxyNoticesEnabled,
        isFocused: () => vscode.window.state.focused,
        notify: () => offerToolProxyAction(
            'warning.claudeCodeProxyDiffers', 'action.copyAndOpenSettings', copyValuesAndOpenSettings)
    });
    const subscriptions = vscode.Disposable.from(monitor, vscode.window.onDidChangeWindowState(state => {
        if (state.focused) {
            monitor.focusGained();
        }
    }));
    return {
        terminalProxyWritten: (httpUrl, httpsUrl) => {
            written = { httpUrl, httpsUrl };
            // Claude Code's servers are HTTPS; it uses the HTTP proxy when there is no other.
            monitor.terminalRouteWritten(toPublicProxyHref(httpsUrl || httpUrl) ?? '');
        },
        dispose: () => { subscriptions.dispose(); }
    };
}

/** Claude Code reads this setting from the user's settings only, so a workspace cannot set it. */
function extensionEnvironment(): EnvironmentLayer {
    const setting = vscode.workspace.getConfiguration('claudeCode').inspect<unknown>('environmentVariables')?.globalValue;
    const layer: Record<string, string> = {};
    for (const entry of Array.isArray(setting) ? setting as unknown[] : []) {
        const { name, value } = (entry ?? {}) as { name?: unknown; value?: unknown };
        if (typeof name === 'string' && typeof value === 'string') {
            layer[name] = value;
        }
    }
    return layer;
}
