import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { findCommandOnPath, findNodeExecutable } from './NpmInvocation';

const execFileAsync = promisify(execFile);
const STATUS_TIMEOUT_MS = 10_000;
const STATUS_ARGS = ['app-server', 'daemon', 'version'];

export interface CodexInvocation {
    command: string;
    args: string[];
}

type CodexCommandRunner = (
    command: string,
    args: string[],
    options: { encoding: 'utf8'; windowsHide: boolean; timeout: number; maxBuffer: number; cwd: string; signal: AbortSignal }
) => Promise<{ stdout: string }>;

export interface CodexCommandOptions {
    isWindows?: boolean;
    env?: NodeJS.ProcessEnv;
    run?: CodexCommandRunner;
}

/**
 * How to start Codex without a shell, or `undefined` when it is not on `PATH`.
 * On Windows an npm install puts only a `.cmd` wrapper there, which `execFile`
 * cannot start; its script is run with `node`, as `resolveNpmInvocation` does.
 */
export function resolveCodexInvocation(
    codexArgs: string[],
    isWindows: boolean,
    env: NodeJS.ProcessEnv
): CodexInvocation | undefined {
    const executable = findCommandOnPath(isWindows ? 'codex.exe' : 'codex', isWindows, env);
    if (executable) {
        return { command: executable, args: codexArgs };
    }
    const wrapper = isWindows ? findCommandOnPath('codex.cmd', true, env) : undefined;
    if (!wrapper) {
        return undefined;
    }
    const directory = path.dirname(wrapper);
    const script = path.join(directory, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    const node = findNodeExecutable(directory, env);
    return node && fs.existsSync(script) ? { command: node, args: [script, ...codexArgs] } : undefined;
}

/**
 * Whether the background server that Codex CLI sessions share is running.
 * Codex exits with an error when it is not, and so does a version that has no
 * such server; both mean there is nothing to restart. Read-only, and the output
 * is neither logged nor returned.
 */
export async function isCodexServerRunning(
    signal: AbortSignal,
    { isWindows = process.platform === 'win32', env = process.env, run = execFileAsync }: CodexCommandOptions = {}
): Promise<boolean> {
    const invocation = resolveCodexInvocation(STATUS_ARGS, isWindows, env);
    if (!invocation) {
        return false;
    }
    try {
        const { stdout } = await run(invocation.command, invocation.args, {
            encoding: 'utf8', windowsHide: true, timeout: STATUS_TIMEOUT_MS, maxBuffer: 64 * 1024, cwd: os.homedir(), signal
        });
        const status: unknown = JSON.parse(stdout);
        return typeof status === 'object' && status !== null && (status as { status?: unknown }).status === 'running';
    } catch {
        return false;
    }
}
