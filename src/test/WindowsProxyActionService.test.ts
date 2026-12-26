import * as assert from 'assert';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { I18nManager } from '../i18n/I18nManager';
import { WindowsProxyActionService } from '../remediation/WindowsProxyActionService';
import { PlatformMocker } from './crossPlatformMockers';

suite('WindowsProxyActionService manual WinHTTP reset (#192)', () => {
    const i18n = I18nManager.getInstance();
    let sandbox: sinon.SinonSandbox;
    let enabled: boolean | undefined;
    let warning: sinon.SinonStub;
    let info: sinon.SinonStub;
    let error: sinon.SinonStub;
    let runner: sinon.SinonStub;
    let service: WindowsProxyActionService;

    setup(() => {
        sandbox = sinon.createSandbox();
        enabled = undefined;
        sandbox.stub(vscode.workspace, 'getConfiguration').returns({
            get: (key: string, fallback?: unknown) => key === 'windowsActionsEnabled' ? enabled ?? fallback : fallback
        } as vscode.WorkspaceConfiguration);
        warning = sandbox.stub(vscode.window, 'showWarningMessage').resolves(undefined);
        info = sandbox.stub(vscode.window, 'showInformationMessage').resolves(undefined);
        error = sandbox.stub(vscode.window, 'showErrorMessage').resolves(undefined);
        runner = sandbox.stub().resolves({ stdout: '', stderr: '' });
        service = new WindowsProxyActionService(runner);
    });

    teardown(() => sandbox.restore());

    test('skips a non-Windows extension host even with actions enabled', async () => {
        const restore = PlatformMocker.mockPlatform('linux');
        try {
            enabled = true;
            assert.deepStrictEqual(await service.resetWinHttpProxy(), { success: false, skippedReason: 'notWindows' });
            sinon.assert.notCalled(warning);
            sinon.assert.notCalled(runner);
        } finally {
            restore();
        }
    });

    suite('Windows extension host', () => {
        let restore: () => void;
        setup(() => { restore = PlatformMocker.mockPlatform('win32'); });
        teardown(() => restore());

        test('leaves Windows actions disabled by default without offering a reset', async () => {
            assert.deepStrictEqual(await service.resetWinHttpProxy(), { success: false, skippedReason: 'disabled' });
            sinon.assert.calledOnceWithExactly(warning, i18n.t('windowsAction.disabled'));
            sinon.assert.notCalled(runner);
        });

        test('neither dismissing the prompt nor choosing Cancel runs netsh', async () => {
            enabled = true;
            warning.onSecondCall().resolves(i18n.t('action.cancel'));
            for (let attempt = 0; attempt < 2; attempt++) {
                assert.deepStrictEqual(await service.resetWinHttpProxy(), { success: false, skippedReason: 'cancelled' });
            }
            sinon.assert.calledTwice(warning);
            sinon.assert.notCalled(runner);
            sinon.assert.notCalled(info);
        });

        test('waits for explicit modal approval before issuing the single reset command', async () => {
            enabled = true;
            let approve!: (choice: string) => void;
            warning.returns(new Promise<string>(resolve => { approve = resolve; }));
            const result = service.resetWinHttpProxy();
            const choice = i18n.t('action.resetWinHttpProxy');
            sinon.assert.calledOnceWithExactly(warning, i18n.t('windowsAction.resetWinHttpConfirm'),
                { modal: true }, choice, i18n.t('action.cancel'));
            sinon.assert.notCalled(runner);
            approve(choice);
            assert.deepStrictEqual(await result, { success: true });
            sinon.assert.calledOnceWithExactly(runner, 'netsh', ['winhttp', 'reset', 'proxy']);
            sinon.assert.calledOnceWithExactly(info, i18n.t('windowsAction.resetWinHttpSuccess'));
        });

        test('reports a sanitized failure without retrying or announcing success', async () => {
            enabled = true;
            warning.resolves(i18n.t('action.resetWinHttpProxy'));
            runner.rejects(new Error('Access denied for http://user:private-value@proxy.example.com:8080'));
            const result = await service.resetWinHttpProxy();
            assert.strictEqual(result.success, false);
            assert.match(result.errorSanitized ?? '', /Access denied/);
            assert.doesNotMatch(result.errorSanitized ?? '', /private-value/);
            sinon.assert.calledOnce(runner);
            sinon.assert.calledOnce(error);
            assert.doesNotMatch(error.firstCall.args[0], /private-value/);
            sinon.assert.notCalled(info);
        });
    });
});
