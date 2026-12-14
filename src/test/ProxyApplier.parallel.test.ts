import * as assert from 'assert';
import type * as vscode from 'vscode';
import { ProxyApplier } from '../core/ProxyApplier';
import { ownershipForApply, TargetOwnershipStore } from '../core/TargetOwnershipStore';
import { I18nManager } from '../i18n/I18nManager';
import { ProxyCredentialStore } from '../security/ProxyCredentialStore';
import { InputSanitizer } from '../validation/InputSanitizer';
import { ProxyUrlValidator } from '../validation/ProxyUrlValidator';

type Args = ConstructorParameters<typeof ProxyApplier>;
type Writer = (name: string) => Promise<{ success: boolean; error?: string; errorType?: string }>;

function gate() {
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    return { waiting, release };
}

function harness(write: Writer, ownership?: TargetOwnershipStore) {
    const messages: string[] = [];
    const titles: string[] = [];
    const notices: string[] = [];
    const manager = (name: string) => ({
        setProxy: () => write(name),
        unsetProxy: () => write(name)
    });
    const notifier = {
        showSuccess: () => notices.push('success'),
        showError: () => notices.push('error'),
        showProgressNotification: <T>(title: string, task: (p: vscode.Progress<{ message?: string }>) => Promise<T>) => {
            titles.push(title);
            return task({ report: value => messages.push(value.message ?? '') });
        }
    };
    const applier = new ProxyApplier(
        manager('git') as unknown as Args[0],
        manager('vscode') as unknown as Args[1],
        manager('npm') as unknown as Args[2],
        new ProxyUrlValidator(),
        new InputSanitizer(),
        notifier as unknown as Args[5],
        undefined,
        manager('terminal') as unknown as Args[7],
        manager('pip') as unknown as Args[8],
        ownership
    );
    return { applier, messages, titles, notices };
}

/** Snapshot reads and delayed writes expose lost updates hidden by an in-memory object shared by reference. */
function ownershipHarness(rejectFirstWrite = false, lagReads = false) {
    const state = new Map<string, unknown>();
    let previous: unknown;
    let stale = false;
    const secrets = new Map<string, string>();
    let keysCreated = 0;
    const memento = {
        get: (key: string, fallback: unknown) => structuredClone((stale ? previous : state.get(key)) ?? fallback),
        update: async (key: string, value: unknown) => {
            await Promise.resolve();
            if (rejectFirstWrite) {
                rejectFirstWrite = false;
                throw new Error('ownership storage unavailable');
            }
            previous = state.get(key);
            state.set(key, structuredClone(value));
            stale = lagReads;
        }
    } as unknown as vscode.Memento;
    const credentials = new ProxyCredentialStore({
        get: async (key: string) => secrets.get(key),
        store: async (key: string, value: string) => {
            keysCreated++;
            await Promise.resolve();
            secrets.set(key, value);
        }
    } as unknown as vscode.SecretStorage);
    return {
        store: new TargetOwnershipStore(memento, credentials, ''),
        keysCreated: () => keysCreated,
        catchUp: () => { stale = false; }
    };
}

suite('ProxyApplier parallel targets (#174)', () => {
    const url = 'http://proxy.example.test:8080';
    const ids = ['git.global.http.proxy', 'vscode.http.proxy', 'npm.user.proxy', 'npm.user.https-proxy', 'pip.user.global.proxy'];

    for (const enabled of [true, false]) {
        test(`${enabled ? 'Auto' : 'Off'} starts independent targets, joins the slow writer and reports failures in plan order`, async () => {
            const i18n = I18nManager.getInstance();
            i18n.initialize('en');
            const first = enabled ? 'vscode' : 'git';
            const slow = gate();
            const started: string[] = [];
            const { applier, messages, titles, notices } = harness(async name => {
                started.push(name);
                if (name === first) {
                    await slow.waiting;
                    throw new Error('writer rejected');
                }
                if (name === 'npm') {
                    return { success: false, error: 'not installed', errorType: 'NOT_INSTALLED' };
                }
                if (name === 'pip') {
                    return { success: false, error: 'read-only configuration', errorType: 'NO_PERMISSION' };
                }
                return { success: true };
            });
            const applying = applier.applyProxyDetailed(url, enabled, { showProgress: true });
            try {
                await new Promise<void>(resolve => setImmediate(resolve));
                assert.deepStrictEqual(started.sort(), ['git', 'npm', 'pip', 'terminal', 'vscode']);
                assert.deepStrictEqual(notices, []);
                assert.deepStrictEqual(titles, [i18n.t(enabled ? 'progress.title.applyingSettings' : 'progress.clearingProxySettings')]);
                assert.strictEqual(messages.at(-1), i18n.t(enabled ? 'progress.vscodeConfigApplying' : 'progress.gitConfigClearing'));
            } finally {
                slow.release();
            }
            const result = await applying;
            assert.strictEqual(result.success, false);
            assert.strictEqual(result.results.terminalEnvOutcome, enabled ? 'configured' : 'cleared');
            assert.strictEqual(result.results.npmOutcome, 'skippedUnavailable');
            assert.deepStrictEqual(result.errors.map(e => e.target), [
                enabled ? 'VSCode configuration' : 'Git configuration', 'pip configuration'
            ]);
            assert.strictEqual(result.errors[1].errorType, 'NO_PERMISSION');
            assert.deepStrictEqual(notices, ['error']);
        });
    }

    test('parallel credentialed writes share one HMAC key and concurrent removals keep every change', async () => {
        const { store, keysCreated } = ownershipHarness();
        const { applier } = harness(async () => ({ success: true }), store);
        const credentialed = 'http://user:example@proxy.example.test:8080';
        assert.strictEqual(await applier.applyProxy(credentialed, true), true);
        assert.strictEqual(keysCreated(), 1);
        for (const id of ids) {
            assert.strictEqual(await store.inspectOwnership(id, credentialed, true), 'owned', id);
        }
        await Promise.all(ids.map(id => store.remove(id)));
        for (const id of ids) {
            assert.strictEqual(store.get(id), undefined, id);
        }
    });

    test('a lagging Memento snapshot cannot erase another target or resurrect removed records', async () => {
        const { store, catchUp } = ownershipHarness(false, true);
        const { applier } = harness(async () => ({ success: true }), store);
        assert.ok(await applier.applyProxy(url, true));
        catchUp();
        for (const id of ids) {
            assert.strictEqual(await store.inspectOwnership(id, url, false), 'owned', id);
        }
        const removal = ownershipForApply(store);
        await Promise.all(ids.map(id => removal.remove(id)));
        catchUp();
        for (const id of ids) {
            assert.strictEqual(store.get(id), undefined, id);
        }
    });

    test('a rejected ownership write fails its target and does not strand the other targets', async () => {
        const { store } = ownershipHarness(true);
        const { applier, notices } = harness(async () => ({ success: true }), store);
        const result = await applier.applyProxyDetailed(url, true);
        assert.strictEqual(result.success, false);
        assert.strictEqual(result.results.vscodeOutcome, 'failed');
        assert.deepStrictEqual(result.errors.map(error => error.target), ['VSCode configuration']);
        assert.strictEqual(store.get('vscode.http.proxy'), undefined);
        for (const id of ids.filter(id => id !== 'vscode.http.proxy')) {
            assert.strictEqual(store.get(id)?.owner, 'otakProxy', id);
        }
        assert.deepStrictEqual(notices, ['error']);
    });
});
