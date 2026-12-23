import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { ProxyByScheme } from '../config/TerminalEnvConfigManager';
import { isCodexServerRunning } from '../utils/CodexInvocation';
import { toPublicProxyHref } from '../utils/ProxyUrlIdentity';
import { CodexProxyRestartMonitor } from './CodexProxyRestartMonitor';
import { offerToolProxyAction, ToolProxyNotice, ToolProxyNoticeRecord, toolProxyNoticesEnabled } from './ToolProxyNotice';

const CODEX_EXTENSION_ID = 'openai.chatgpt';
const RESTART_COMMAND = 'codex app-server daemon restart';

export interface CodexProxyRestartNotificationOptions {
    /**
     * What new terminals got when this window started, if it is known: another
     * proxy after that is a change even when nothing has been recorded yet.
     */
    startingProxy?: ProxyByScheme;
    isServerRunning?: (signal: AbortSignal) => Promise<boolean>;
}

/** Shows the notices of `CodexProxyRestartMonitor` and runs what their buttons say (#181). */
export function startCodexProxyRestartNotification(
    storageDirectory: string,
    { startingProxy, isServerRunning = isCodexServerRunning }: CodexProxyRestartNotificationOptions
): ToolProxyNotice {
    const record = new ToolProxyNoticeRecord(storageDirectory, 'codex-checked-route.json');
    const monitor = new CodexProxyRestartMonitor({
        readWindowProxy: () => vscode.workspace.getConfiguration('http').get<string>('proxy') ?? '',
        isCodexExtensionActive: () => vscode.extensions.getExtension(CODEX_EXTENSION_ID)?.isActive === true,
        isCodexServerRunning: isServerRunning,
        loadCheckedRoute: async () => (await record.load()).route ?? (startingProxy && terminalRoute(startingProxy.httpUrl, startingProxy.httpsUrl)),
        saveCheckedRoute: route => record.save({ route }),
        canNotify: toolProxyNoticesEnabled,
        isFocused: () => vscode.window.state.focused,
        notifyWindowReload: () => offerToolProxyAction('warning.codexWindowProxyChanged', 'action.reloadWindow',
            () => vscode.commands.executeCommand('workbench.action.reloadWindow')),
        notifyServerRestart: () => offerToolProxyAction('warning.codexServerProxyChanged', 'action.restartCodex', restartServerInTerminal)
    });
    const subscriptions = vscode.Disposable.from(
        monitor,
        vscode.workspace.onDidChangeConfiguration(event => {
            if (event.affectsConfiguration('http.proxy')) {
                monitor.windowProxyChanged();
            }
        }),
        vscode.window.onDidChangeWindowState(state => {
            if (state.focused) {
                monitor.focusGained();
            }
        })
    );
    return {
        terminalProxyWritten: (httpUrl, httpsUrl) => monitor.terminalRouteWritten(terminalRoute(httpUrl, httpsUrl)),
        dispose: () => { subscriptions.dispose(); }
    };
}

/** Free of credentials, and one spelling per address, so the same proxy never looks like a change. */
function terminalRoute(httpUrl: string, httpsUrl: string): string {
    const [http, https] = [httpUrl, httpsUrl].map(url => toPublicProxyHref(url) ?? '');
    return http === https ? http : `${http} ${https}`;
}

/**
 * A terminal, not a child process: it already has the current proxy variables,
 * and the user sees what the restart does. On Windows `cmd.exe` runs the npm
 * wrapper whatever the PowerShell execution policy is. The home directory is
 * the working directory because `cmd.exe` looks there first for `codex`, and a
 * workspace may contain a file of that name.
 */
function restartServerInTerminal(): void {
    const terminal = vscode.window.createTerminal({
        name: 'Codex',
        cwd: os.homedir(),
        shellPath: process.platform === 'win32'
            ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe')
            : undefined
    });
    terminal.show();
    terminal.sendText(RESTART_COMMAND);
}
