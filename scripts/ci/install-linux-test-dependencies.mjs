#!/usr/bin/env node
/**
 * @file install-linux-test-dependencies
 * @description The "Install Linux test dependencies" step of every workflow job
 * that runs `xvfb-run` (the unit lane, the smoke lane and the VS Code
 * extension-host lane): installs xvfb.
 *
 * `apt-get update` refreshes every package source on the runner, including
 * ones this repository has nothing to do with. When one of them fails - a 403
 * from packages.microsoft.com ended the v3.2.23 publish build with exit code
 * 100 before a single registry was touched - the old one-liner
 * `apt-get update && apt-get install -y xvfb` stopped at the update, although
 * xvfb comes from the Ubuntu archive, whose indexes the same update had just
 * refreshed. A failed update is now a warning and the install decides: it is
 * the only thing that fails the step, so a package that really cannot be
 * installed is still caught here instead of as "xvfb-run: command not found"
 * three steps later.
 *
 * Plain ESM with node built-ins only, like the other scripts the workflows
 * run: they have to work before anything is compiled. The workflow policy test
 * (releaseWorkflowPolicy.test.ts) requires every job that runs `xvfb-run` to
 * call this script and forbids an inline `apt-get`, so there is one copy of
 * this behaviour to change and to test.
 *
 * Usage (CI):  node scripts/ci/install-linux-test-dependencies.mjs
 */

import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGES = Object.freeze(['xvfb']);

/**
 * `sudo apt-get <args>` with its output passed through to the job log.
 * Returns the exit status; a process that could not be started or was killed
 * by a signal has no status and counts as failed.
 *
 * @param {typeof spawnSync} [spawn] injected so a test can see the command line
 * @param {(line: string) => void} [log]
 * @returns {(args: string[]) => number}
 */
export function aptRunner(spawn = spawnSync, log = console.log) {
    return args => {
        const result = spawn('sudo', ['apt-get', ...args], { stdio: 'inherit' });
        if (result.error) {
            log(`sudo apt-get ${args[0]} could not be run: ${result.error.message}`);
        }
        return result.status ?? 1;
    };
}

/**
 * @param {{ apt?: (args: string[]) => number, log?: (line: string) => void }} [options]
 * @returns {number} the step's exit status: 0, or the install's own status
 */
export function installLinuxTestDependencies({ apt = aptRunner(), log = console.log } = {}) {
    const update = apt(['update']);
    if (update !== 0) {
        log(
            `::warning title=apt-get update failed::exit ${update}. A package source failed to refresh; ` +
            `installing ${PACKAGES.join(' ')} from the package indexes already on the runner. ` +
            'The install decides whether this step passes.'
        );
    }

    const install = apt(['install', '-y', ...PACKAGES]);
    if (install !== 0) {
        const stale = update !== 0
            ? ' The apt-get update failure above may have left the package indexes stale.'
            : '';
        log(`::error title=apt-get install failed::exit ${install} installing ${PACKAGES.join(' ')}.${stale}`);
        return install;
    }
    return 0;
}

const invokedAsScript = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedAsScript) {
    process.exitCode = installLinuxTestDependencies();
}
