import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isCodexServerRunning, resolveCodexInvocation } from '../../utils/CodexInvocation';

suite('CodexInvocation (#181)', () => {
    let directory: string;
    const signal = new AbortController().signal;
    const ARGS = ['app-server', 'daemon', 'version'];

    const add = (...segments: string[]): string => {
        const file = path.join(directory, ...segments);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, '', { mode: 0o755 });
        return file;
    };
    const env = (): NodeJS.ProcessEnv => ({ PATH: directory });

    setup(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), 'otak-codex-')); });
    teardown(() => { fs.rmSync(directory, { recursive: true, force: true }); });

    test('Windows: a native codex.exe is started directly', () => {
        const executable = add('codex.exe');
        assert.deepStrictEqual(resolveCodexInvocation(ARGS, true, env()), { command: executable, args: ARGS });
    });

    test('Windows: an npm wrapper is replaced by node and its script, never a shell', () => {
        add('codex');
        add('codex.cmd');
        const node = add('node.exe');
        const script = add('node_modules', '@openai', 'codex', 'bin', 'codex.js');
        assert.deepStrictEqual(resolveCodexInvocation(ARGS, true, env()), { command: node, args: [script, ...ARGS] });
    });

    test('Windows: a wrapper of an unknown layout is not started', () => {
        add('codex.cmd');
        add('node.exe');
        assert.strictEqual(resolveCodexInvocation(ARGS, true, env()), undefined);
    });

    test('without Codex on PATH nothing is started', async () => {
        assert.strictEqual(resolveCodexInvocation(ARGS, false, env()), undefined);
        const running = await isCodexServerRunning(signal, {
            isWindows: true, env: env(), run: async () => { throw new Error('must not start a process'); }
        });
        assert.strictEqual(running, false);
    });

    const answers: Array<[string, () => Promise<{ stdout: string }>, boolean]> = [
        ['running', async () => ({ stdout: '{"status":"running","backend":"pid"}\n' }), true],
        ['another status', async () => ({ stdout: '{"status":"notRunning"}' }), false],
        ['output that is not JSON', async () => ({ stdout: 'codex-cli 0.100.0' }), false],
        ['JSON that is not an object', async () => ({ stdout: 'null' }), false],
        ['a failed command', async () => { throw Object.assign(new Error('exit 1'), { code: 1 }); }, false]
    ];
    for (const [name, run, expected] of answers) {
        test(`${name} means ${expected ? 'running' : 'nothing to restart'}`, async () => {
            const executable = add('codex.exe');
            const calls: unknown[][] = [];
            const running = await isCodexServerRunning(signal, {
                isWindows: true, env: env(), run: (command, args, options) => {
                    calls.push([command, args, options.cwd, options.windowsHide]);
                    return run();
                }
            });
            assert.strictEqual(running, expected);
            assert.deepStrictEqual(calls, [[executable, ARGS, os.homedir(), true]]);
        });
    }
});
