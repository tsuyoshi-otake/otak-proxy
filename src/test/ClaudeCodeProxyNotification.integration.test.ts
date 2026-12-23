import * as assert from 'assert';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { I18nManager } from '../i18n/I18nManager';
import { startClaudeCodeProxyNotification } from '../monitoring/ClaudeCodeProxyNotification';
import { PROXY_SETTLE_MS } from '../monitoring/SettledRouteCheck';
import { ToolProxyNotice } from '../monitoring/ToolProxyNotice';
import { Logger } from '../utils/Logger';

const PROXY = 'http://notice-user:notice-secret@proxy.notice.invalid:8080';
const PUBLIC_PROXY = 'http://proxy.notice.invalid:8080/';
/** Taken before the clock is faked: file reads need real time. */
const realSetTimeout = setTimeout;

suite('Claude Code proxy notification (#183)', () => {
    let sandbox: sinon.SinonSandbox;
    let clock: sinon.SinonFakeTimers;
    let root: string;
    let settingsFile: string;
    let warning: sinon.SinonStub;
    let copied: string[];
    let logged: sinon.SinonSpy;
    let settings: Record<string, unknown>;
    let claudeVariables: unknown;
    let environment: NodeJS.ProcessEnv;
    let notification: ToolProxyNotice | undefined;

    const start = (): ToolProxyNotice => {
        notification?.dispose();
        return notification = startClaudeCodeProxyNotification(path.join(root, 'storage'), {
            environment,
            writeClipboard: async text => { copied.push(text); }
        });
    };
    const settle = async (done: () => boolean | Promise<boolean>): Promise<void> => {
        await clock.tickAsync(PROXY_SETTLE_MS);
        for (let i = 0; i < 500 && !await done(); i++) {
            await new Promise(resolve => realSetTimeout(resolve, 10));
        }
        assert.ok(await done(), 'the notice did not settle');
    };
    const record = () => fs.readFile(path.join(root, 'storage', 'claude-code-checked-route.json'), 'utf8').catch(() => '');
    const recorded = async () => (await record()) !== '';

    setup(async () => {
        root = await fs.mkdtemp(path.join(os.tmpdir(), 'otak-claude-notice-'));
        settingsFile = path.join(root, 'claude', 'settings.json');
        await fs.mkdir(path.dirname(settingsFile));
        environment = { CLAUDE_CONFIG_DIR: path.dirname(settingsFile) };
        sandbox = sinon.createSandbox();
        clock = sandbox.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        settings = {};
        claudeVariables = undefined;
        copied = [];
        warning = sandbox.stub(vscode.window, 'showWarningMessage').resolves(undefined);
        logged = sandbox.spy(Logger, 'warn');
        sandbox.stub(vscode.window, 'state').value({ focused: true });
        sandbox.stub(vscode.extensions, 'getExtension').callsFake(id =>
            id === 'anthropic.claude-code' ? { isActive: true } as vscode.Extension<unknown> : undefined);
        const realConfiguration = vscode.workspace.getConfiguration.bind(vscode.workspace);
        sandbox.stub(vscode.workspace, 'getConfiguration').callsFake((section, scope) =>
            section === 'otakProxy' || section === 'claudeCode' ? ({
                get: (key: string, fallback?: unknown) => settings[`${section}.${key}`] ?? fallback,
                inspect: (key: string) => key === 'environmentVariables'
                    ? { key, globalValue: claudeVariables, workspaceValue: [{ name: 'HTTPS_PROXY', value: PUBLIC_PROXY }] }
                    : undefined
            }) as unknown as vscode.WorkspaceConfiguration : realConfiguration(section, scope));
        I18nManager.getInstance().initialize('en');
    });
    teardown(async () => {
        notification?.dispose();
        notification = undefined;
        sandbox.restore();
        await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
        // VS Code watches the folder of an open file for a moment after it is closed.
        await fs.rm(root, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 });
    });

    test('the notice names no proxy; only its button copies the values and opens the file, which stays as it is', async () => {
        const original = '{\n\t"env": { "TOKEN": "notice-token" }\n}\n';
        await fs.writeFile(settingsFile, original, 'utf8');
        const current = start();
        current.terminalProxyWritten(PROXY, PROXY);
        await settle(() => warning.callCount === 1);
        const [message, button] = warning.firstCall.args as string[];
        assert.ok(message.includes('Claude Code') && !/notice-|invalid/.test(message), message);
        assert.strictEqual(copied.length, 0, 'closing the notice does nothing');

        warning.resolves(button);
        current.terminalProxyWritten('http://other.notice.invalid:1', 'http://other.notice.invalid:2');
        await settle(() => vscode.window.activeTextEditor?.document.uri.fsPath.toLowerCase() === settingsFile.toLowerCase());
        const document = vscode.window.activeTextEditor!.document;
        assert.deepStrictEqual([document.isDirty, document.getText()], [false, original]);
        assert.deepStrictEqual(JSON.parse(original.replace('"env": {', opening => opening + copied[0])), {
            env: {
                HTTP_PROXY: 'http://other.notice.invalid:1', HTTPS_PROXY: 'http://other.notice.invalid:2',
                NO_PROXY: 'localhost,127.0.0.1,::1', TOKEN: 'notice-token'
            }
        });
        assert.ok(!copied[0].includes('TOKEN'));
        assert.strictEqual(await fs.readFile(settingsFile, 'utf8'), original);
    });

    test('without a settings file the button opens a new one and creates nothing', async () => {
        const current = start();
        warning.callsFake(async (_message: string, button: string) => button);
        current.terminalProxyWritten(PROXY, PROXY);
        await settle(() => vscode.window.activeTextEditor?.document.isUntitled === true);
        assert.strictEqual(vscode.window.activeTextEditor!.document.uri.fsPath.toLowerCase(), settingsFile.toLowerCase());
        assert.strictEqual((JSON.parse(copied[0]) as { env: Record<string, string> }).env.HTTPS_PROXY,
            'http://USER:PASSWORD@proxy.notice.invalid:8080');
        await assert.rejects(fs.access(settingsFile));
    });

    test('knows the proxy from the settings file, then the extension setting, then the environment', async () => {
        const layers: [name: string, prepare: () => unknown][] = [
            ['environment', () => { environment.HTTPS_PROXY = PROXY; }],
            ['extension setting', () => {
                environment.HTTPS_PROXY = 'http://own.invalid:1';
                claudeVariables = [{ name: 'HTTPS_PROXY', value: PROXY }, { name: 1 }, null];
            }],
            ['settings file', () => {
                claudeVariables = [{ name: 'HTTPS_PROXY', value: 'http://own.invalid:1' }];
                return fs.writeFile(settingsFile, JSON.stringify({ env: { HTTPS_PROXY: PROXY } }), 'utf8');
            }]
        ];
        for (const [name, prepare] of layers) {
            await fs.rm(path.join(root, 'storage'), { recursive: true, force: true });
            await prepare();
            const before = warning.callCount;
            const current = start();
            current.terminalProxyWritten(PROXY, PROXY);
            await settle(recorded);
            assert.strictEqual(warning.callCount, before, `${name}: the same proxy`);
            current.terminalProxyWritten('', '');
            await settle(() => warning.callCount === before + 1);
        }
    });

    test('Off without masking gives terminals the inherited proxy again, so Claude Code on it is no difference', async () => {
        environment.HTTP_PROXY = PROXY;
        for (const [httpUrl, httpsUrl] of [[PROXY, PROXY], [PROXY, '']]) {
            await fs.rm(path.join(root, 'storage'), { recursive: true, force: true });
            const before = warning.callCount;
            const current = start();
            current.terminalProxyWritten(PROXY, PROXY);
            await settle(recorded);
            current.terminalProxyWritten(httpUrl, httpsUrl);
            await clock.tickAsync(PROXY_SETTLE_MS);
            // Nothing is recorded for a known proxy, so give a wrong check the time to tell.
            await new Promise(resolve => realSetTimeout(resolve, 200));
            assert.strictEqual(warning.callCount, before);
            assert.strictEqual((JSON.parse(await record()) as { route: string }).route, PUBLIC_PROXY);
        }
    });

    test('a value in the workspace is ignored, as Claude Code ignores it', async () => {
        const current = start();
        current.terminalProxyWritten(PROXY, PROXY);
        await settle(() => warning.callCount === 1);
    });

    test('the record has no credentials, and a broken settings file is neither logged nor copied', async () => {
        await fs.writeFile(settingsFile, '{ "env": { "TOKEN": "notice-token" ', 'utf8');
        const current = start();
        warning.callsFake(async (_message: string, button: string) => button);
        current.terminalProxyWritten(PROXY, PROXY);
        await settle(() => copied.length === 1);
        assert.deepStrictEqual(JSON.parse(await record()), { route: PUBLIC_PROXY, lastProxy: PUBLIC_PROXY });
        assert.ok(!copied[0].includes('notice-token'));
        assert.ok(!JSON.stringify(logged.args).includes('notice-'));
    });

    test('notificationLevel off shows nothing', async () => {
        settings['otakProxy.notificationLevel'] = 'off';
        start().terminalProxyWritten(PROXY, PROXY);
        await settle(recorded);
        assert.strictEqual(warning.callCount, 0);
    });
});
