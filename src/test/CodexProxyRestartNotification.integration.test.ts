import * as assert from 'assert';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { ProxyByScheme, TerminalEnvConfigManager } from '../config/TerminalEnvConfigManager';
import { I18nManager } from '../i18n/I18nManager';
import { startCodexProxyRestartNotification } from '../monitoring/CodexProxyRestartNotification';
import { PROXY_SETTLE_MS } from '../monitoring/SettledRouteCheck';
import { ToolProxyNotice } from '../monitoring/ToolProxyNotice';

const PROXY = 'http://notice-user:notice-secret@proxy.notice.invalid:8080';
const PUBLIC_PROXY = 'http://proxy.notice.invalid:8080/';
/** Taken before the clock is faked: file reads need real time. */
const realSetTimeout = setTimeout;

suite('Codex proxy restart notification (#181)', () => {
    let sandbox: sinon.SinonSandbox;
    let clock: sinon.SinonFakeTimers;
    let storage: string;
    let warning: sinon.SinonStub;
    let execute: sinon.SinonStub;
    let createTerminal: sinon.SinonStub;
    let terminal: { show: sinon.SinonSpy; sendText: sinon.SinonSpy };
    let settings: Record<string, unknown>;
    let codexActive: boolean;
    let configurationChanged: (event: vscode.ConfigurationChangeEvent) => void;
    let probes: number;
    let notification: ToolProxyNotice;

    const NO_PROXY = { httpUrl: '', httpsUrl: '' };
    const start = (known: { startingProxy?: ProxyByScheme } = { startingProxy: NO_PROXY }, running = true): void => {
        notification = startCodexProxyRestartNotification(storage, {
            ...known,
            isServerRunning: async () => { probes++; return running; }
        });
    };
    /** Real file reads run between the fake ticks, so wait for the outcome itself. */
    const settle = async (done: () => boolean | Promise<boolean>): Promise<void> => {
        await clock.tickAsync(PROXY_SETTLE_MS);
        for (let i = 0; i < 500 && !await done(); i++) {
            await new Promise(resolve => realSetTimeout(resolve, 10));
        }
        assert.ok(await done(), 'the notice did not settle');
    };
    const savedFile = () => fs.readFile(path.join(storage, 'codex-checked-route.json'), 'utf8').catch(() => '');
    const setHttpProxy = (value: string): void => {
        settings['http.proxy'] = value;
        configurationChanged({ affectsConfiguration: section => section === 'http.proxy' });
    };

    setup(async () => {
        storage = await fs.mkdtemp(path.join(os.tmpdir(), 'otak-codex-notice-'));
        sandbox = sinon.createSandbox();
        clock = sandbox.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        settings = {};
        codexActive = true;
        probes = 0;
        warning = sandbox.stub(vscode.window, 'showWarningMessage').resolves(undefined);
        execute = sandbox.stub(vscode.commands, 'executeCommand').resolves(undefined);
        terminal = { show: sandbox.spy(), sendText: sandbox.spy() };
        createTerminal = sandbox.stub(vscode.window, 'createTerminal').returns(terminal as unknown as vscode.Terminal);
        sandbox.stub(vscode.window, 'state').value({ focused: true });
        sandbox.stub(vscode.extensions, 'getExtension').callsFake(id =>
            id === 'openai.chatgpt' ? { isActive: codexActive } as vscode.Extension<unknown> : undefined);
        sandbox.stub(vscode.workspace, 'getConfiguration').callsFake(section => ({
            get: (key: string, fallback?: unknown) => settings[`${section}.${key}`] ?? fallback
        }) as unknown as vscode.WorkspaceConfiguration);
        sandbox.stub(vscode.workspace, 'onDidChangeConfiguration').callsFake(listener => {
            configurationChanged = listener;
            return new vscode.Disposable(() => undefined);
        });
        I18nManager.getInstance().initialize('en');
    });
    teardown(async () => {
        notification.dispose();
        sandbox.restore();
        await fs.rm(storage, { recursive: true, force: true });
    });

    test('the reload notice names no proxy, and only its button reloads the window', async () => {
        start();
        setHttpProxy(PROXY);
        await settle(() => warning.callCount === 1);
        const [message, button] = warning.firstCall.args as string[];
        assert.ok(message.includes('Codex') && !/notice-|invalid/.test(message), message);
        assert.strictEqual(button, 'Reload Window');
        assert.strictEqual(execute.callCount, 0, 'closing the notice does nothing');

        warning.resolves(button);
        setHttpProxy('');
        setHttpProxy(PUBLIC_PROXY);
        await settle(() => execute.callCount === 1);
        assert.deepStrictEqual(execute.firstCall.args, ['workbench.action.reloadWindow']);
    });

    test('the restart notice runs the restart in a new terminal outside the workspace, only on its button', async () => {
        start();
        notification.terminalProxyWritten(PROXY, PROXY);
        await settle(() => warning.callCount === 1);
        const [message, button] = warning.firstCall.args as string[];
        assert.ok(message.includes('Codex') && !/notice-|invalid/.test(message), message);
        assert.strictEqual(createTerminal.callCount, 0, 'closing the notice does nothing');

        warning.resolves(button);
        notification.terminalProxyWritten('', '');
        await settle(() => terminal.sendText.callCount === 1);
        const options = createTerminal.firstCall.args[0] as vscode.TerminalOptions;
        assert.strictEqual(options.cwd, os.homedir());
        assert.strictEqual(/cmd\.exe$/.test(options.shellPath ?? ''), process.platform === 'win32');
        assert.deepStrictEqual(terminal.sendText.firstCall.args, ['codex app-server daemon restart']);
        assert.ok(terminal.show.calledBefore(terminal.sendText));
    });

    test('the stored route has no credentials and is known after a restart', async () => {
        start();
        notification.terminalProxyWritten(PROXY, PROXY);
        await settle(async () => (await savedFile()) !== '' && warning.callCount === 1);
        assert.deepStrictEqual(JSON.parse(await savedFile()), { route: PUBLIC_PROXY });

        notification.dispose();
        start({});
        notification.terminalProxyWritten(PROXY, 'http://proxy.notice.invalid:8080');
        await clock.tickAsync(PROXY_SETTLE_MS);
        notification.terminalProxyWritten(PROXY, 'http://other.notice.invalid:8080');
        await settle(() => warning.callCount === 2);
        assert.strictEqual(probes, 2, 'the known route asked nobody');
    });

    test('an update from a version without the record does not report the proxy in use', async () => {
        start({});
        notification.terminalProxyWritten(PROXY, PROXY);
        await settle(async () => (await savedFile()) !== '');
        assert.deepStrictEqual([warning.callCount, probes], [0, 0]);
    });

    test('a proxy that terminals inherited while Off is where the comparison starts', async () => {
        start({ startingProxy: { httpUrl: PROXY, httpsUrl: PROXY } });
        notification.terminalProxyWritten(PROXY, PROXY);
        await clock.tickAsync(PROXY_SETTLE_MS);
        notification.terminalProxyWritten('http://other.notice.invalid:1', 'http://other.notice.invalid:1');
        await settle(() => warning.callCount === 1);
        assert.strictEqual(probes, 1, 'only the new proxy asked Codex');
    });

    test('notificationLevel off shows nothing and starts no process', async () => {
        settings['otakProxy.notificationLevel'] = 'off';
        start();
        setHttpProxy(PROXY);
        notification.terminalProxyWritten(PROXY, PROXY);
        await settle(async () => (await savedFile()) !== '');
        assert.deepStrictEqual([warning.callCount, probes], [0, 0]);
    });

    test('TerminalEnvConfigManager reports what new terminals get, for each way of removing it', async () => {
        const inherited = { HTTP_PROXY: 'http://c.invalid:3', https_proxy: 'http://d.invalid:4' };
        const cases: [maskOnUnset: boolean, environment: Record<string, string>, off: string[]][] = [
            [true, {}, ['', '']],
            [true, inherited, ['', '']],
            [false, {}, ['', '']],
            [false, inherited, ['http://c.invalid:3', 'http://d.invalid:4']]
        ];
        for (const [maskOnUnset, inheritedEnvironment, off] of cases) {
            const written: string[][] = [];
            const manager = new TerminalEnvConfigManager(
                { replace: () => undefined, delete: () => undefined },
                { maskOnUnset, inheritedEnvironment, onProxyWritten: (...urls) => written.push(urls) }
            );
            const { httpUrl, httpsUrl } = manager.proxyWhenOff();
            assert.deepStrictEqual([httpUrl, httpsUrl], off);
            await manager.setProxyByScheme('http://a.invalid:1', 'http://b.invalid:2');
            await manager.unsetProxy();
            assert.deepStrictEqual(written, [['http://a.invalid:1', 'http://b.invalid:2'], off]);
        }
    });
});
