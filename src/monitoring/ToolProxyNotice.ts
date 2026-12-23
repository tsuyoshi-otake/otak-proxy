import { promises as fs } from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { I18nManager } from '../i18n/I18nManager';
import { Logger } from '../utils/Logger';

/** Tells the user that another tool does not follow the proxy otak-proxy applied. */
export interface ToolProxyNotice extends vscode.Disposable {
    /** Call with what new terminals were just given; `''` when the proxy was removed. */
    terminalProxyWritten(httpUrl: string, httpsUrl: string): void;
}

export function toolProxyNoticesEnabled(): boolean {
    return vscode.workspace.getConfiguration('otakProxy').get<string>('notificationLevel', 'warnings') !== 'off';
}

/** The notice stays until the user closes it, so nothing waits for the answer. */
export function offerToolProxyAction(messageKey: string, actionKey: string, run: () => unknown): void {
    const i18n = I18nManager.getInstance();
    const action = i18n.t(actionKey);
    void (async () => {
        if (await vscode.window.showWarningMessage(i18n.t(messageKey), action) === action) {
            await run();
        }
    })().catch(error => Logger.warn('Tool proxy notice failed:', error));
}

/**
 * What a notice has to remember for every window and across restarts. A file, not
 * globalState: VS Code writes an extension's whole globalState at once, so a
 * write here could undo another window's proxy state.
 */
export class ToolProxyNoticeRecord {
    private readonly file: string;

    constructor(private readonly directory: string, fileName: string) {
        this.file = path.join(directory, fileName);
    }

    /** Every value of the record that is text; empty when there is no usable record. */
    async load(): Promise<Partial<Record<string, string>>> {
        try {
            const saved: unknown = JSON.parse(await fs.readFile(this.file, 'utf8'));
            return typeof saved === 'object' && saved !== null
                ? Object.fromEntries(Object.entries(saved).filter(([, value]) => typeof value === 'string'))
                : {};
        } catch {
            return {};
        }
    }

    async save(values: Readonly<Record<string, string>>): Promise<void> {
        await fs.mkdir(this.directory, { recursive: true });
        await fs.writeFile(this.file, JSON.stringify(values), 'utf8');
    }
}
