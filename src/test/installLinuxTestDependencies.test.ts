import * as assert from 'assert';
import * as path from 'path';
import { pathToFileURL } from 'url';

/**
 * Tests for scripts/ci/install-linux-test-dependencies.mjs - the
 * "Install Linux test dependencies" step of every workflow (#165).
 *
 * The step used to be `sudo apt-get update && sudo apt-get install -y xvfb`.
 * A 403 from an unrelated source (packages.microsoft.com) made the update
 * exit 100, `&&` skipped the install, and the v3.2.23 publish build failed
 * before it reached a registry although xvfb comes from the Ubuntu archive.
 * Here the package manager is a recording fake: no test ever runs `sudo`.
 *
 * The module is plain ESM under scripts/ because workflows run it before
 * anything is compiled (see releaseRef.test.ts for the same pattern).
 */

interface AptModule {
    aptRunner: (
        spawn?: (command: string, args: string[], options: object) => SpawnResult,
        log?: (line: string) => void
    ) => (args: string[]) => number;
    installLinuxTestDependencies: (options?: {
        apt?: (args: string[]) => number;
        log?: (line: string) => void;
    }) => number;
}

interface SpawnResult {
    status: number | null;
    error?: Error;
}

const repoRoot = path.resolve(__dirname, '../..');

let mod: AptModule;

/** Runs the step against a fake apt that answers `update` and `install` with the given statuses. */
function runStep(updateStatus: number, installStatus: number): { status: number; calls: string[][]; lines: string[] } {
    const calls: string[][] = [];
    const lines: string[] = [];
    const status = mod.installLinuxTestDependencies({
        apt: args => {
            calls.push(args);
            return args[0] === 'update' ? updateStatus : installStatus;
        },
        log: line => lines.push(line)
    });
    return { status, calls, lines };
}

suite('Linux test dependency install step (#165)', () => {
    suiteSetup(async () => {
        const moduleSpecifier = pathToFileURL(
            path.resolve(repoRoot, 'scripts/ci/install-linux-test-dependencies.mjs')
        ).href;
        mod = await import(moduleSpecifier);
    });

    test('refreshes the indexes, installs xvfb and says nothing when both work', () => {
        const { status, calls, lines } = runStep(0, 0);
        assert.strictEqual(status, 0);
        assert.deepStrictEqual(calls, [['update'], ['install', '-y', 'xvfb']]);
        assert.deepStrictEqual(lines, []);
    });

    test('a failing update is a warning: xvfb is still installed and the step passes', () => {
        // The v3.2.23 publish build: apt-get update exited 100 on a 403 from an unrelated source.
        const { status, calls, lines } = runStep(100, 0);
        assert.strictEqual(status, 0, 'the install, not the update, decides');
        assert.deepStrictEqual(calls, [['update'], ['install', '-y', 'xvfb']], 'the install is still attempted');
        assert.strictEqual(lines.length, 1);
        assert.ok(lines[0].startsWith('::warning '), `a workflow warning, got: ${lines[0]}`);
        assert.ok(lines[0].includes('exit 100'), `names the update status, got: ${lines[0]}`);
    });

    test('a failing install fails the step with the install status, whatever the update did', () => {
        const afterGoodUpdate = runStep(0, 100);
        assert.strictEqual(afterGoodUpdate.status, 100);
        assert.strictEqual(afterGoodUpdate.lines.length, 1);
        assert.ok(afterGoodUpdate.lines[0].startsWith('::error '), afterGoodUpdate.lines[0]);
        assert.ok(!/stale/.test(afterGoodUpdate.lines[0]), 'nothing stale when the update worked');

        // Distinct statuses prove which command the exit status comes from.
        const afterBadUpdate = runStep(100, 7);
        assert.strictEqual(afterBadUpdate.status, 7);
        assert.deepStrictEqual(afterBadUpdate.calls, [['update'], ['install', '-y', 'xvfb']]);
        assert.strictEqual(afterBadUpdate.lines.length, 2);
        assert.ok(afterBadUpdate.lines[0].startsWith('::warning '), afterBadUpdate.lines[0]);
        assert.ok(afterBadUpdate.lines[1].startsWith('::error '), afterBadUpdate.lines[1]);
        assert.ok(/stale/.test(afterBadUpdate.lines[1]), 'points at the failed update as the likely cause');
    });

    suite('aptRunner', () => {
        test('runs apt-get through sudo with the output passed to the job log', () => {
            const seen: Array<{ command: string; args: string[]; options: object }> = [];
            const run = mod.aptRunner((command, args, options) => {
                seen.push({ command, args, options });
                return { status: 0 };
            });
            assert.strictEqual(run(['install', '-y', 'xvfb']), 0);
            assert.deepStrictEqual(seen, [{
                command: 'sudo',
                args: ['apt-get', 'install', '-y', 'xvfb'],
                options: { stdio: 'inherit' }
            }]);
        });

        test('passes the exit status on, and counts a process that never ran or was killed as failed', () => {
            assert.strictEqual(mod.aptRunner(() => ({ status: 100 }))(['update']), 100);
            assert.strictEqual(mod.aptRunner(() => ({ status: null }))(['update']), 1, 'killed by a signal');
            const lines: string[] = [];
            const missing = mod.aptRunner(() => ({ status: null, error: new Error('spawn sudo ENOENT') }), line => lines.push(line));
            assert.strictEqual(missing(['update']), 1, 'sudo missing');
            assert.deepStrictEqual(lines, ['sudo apt-get update could not be run: spawn sudo ENOENT']);
        });
    });
});
