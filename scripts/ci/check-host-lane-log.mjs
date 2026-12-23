#!/usr/bin/env node
/**
 * @file check-host-lane-log
 * @description Fail-closed verdict on the captured output of the VS Code
 * extension-host test lane (`npm test`), run by the CI job that keeps that lane
 * in front of every merge.
 *
 * The exit code alone is not enough: `vscode-test` can return 0 although mocha
 * never reported, because the extension host dying mid-run is logged as
 * "exited with code: 0" and the CLI treats it as success (#85, #93, #135, #150).
 * This script reads the saved output and passes only when
 *   1. mocha's summary reports at least one `N passing`,
 *   2. no `N failing` line is present, and
 *   3. every suite in REQUIRED_SUITES ran at least one passing test.
 *
 * Rule 3 pins the regression tests that import `vscode`. Neither the unit lane
 * nor the smoke lane runs them, so a job that quietly stopped selecting them
 * (a renamed file, a changed selection rule, a skipped suite) would stay green
 * while guarding nothing. A pending-only suite (`suite.skip`) prints its title
 * but proves nothing, so a title alone does not count: it needs a passing test.
 *
 * Input is mocha's `spec` reporter output: top-level suites are indented two
 * spaces, a passing test starts with a check mark (U+2714, or U+221A on a
 * Windows console), and the epilogue prints `N passing` / `N pending` /
 * `N failing`. Lines that are not indented (the host's `[main ...]` chatter)
 * are not spec output and are ignored; ANSI colors and CRLF are tolerated.
 *
 * Usage (CI):  node scripts/ci/check-host-lane-log.mjs <saved-lane-output>
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Top-level suites that no other lane runs - each imports `vscode` - and that
 * guard the Auto: OFF / manual-fallback decisions: the fallback decision and
 * the PAC notice (SystemProxyUpdateService, #65 #158), the end-to-end flow
 * (#152, #158) and the initializer wiring that feeds them (#135). Renaming a
 * suite means editing its title here; a unit test fails while a title is stale.
 */
export const REQUIRED_SUITES = [
    'SystemProxyUpdateService Tests',
    'Auto: OFF and the manual fallback end to end (#152, #158)',
    'ExtensionInitializer Connection Testing Integration',
    'Codex proxy restart notification (#181)',
    'Claude Code proxy notification (#183)'
];

// Built from the code point so this file never contains a literal control character.
const ANSI_ESCAPE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, 'g');
const PASSING_TEST_LINE = /^\s*[✔✓√]\s/u;
const SUMMARY_LINE = /^\s*(\d+) (passing|failing|pending)\b/;
/** The shallowest indentation a spec-reporter line can have (a top-level suite title). */
const SPEC_INDENT = 2;

function indentOf(line) {
    return line.length - line.trimStart().length;
}

function sumSummary(lines, kind) {
    let total = 0;
    let seen = false;
    for (const line of lines) {
        const match = SUMMARY_LINE.exec(line);
        if (match && match[2] === kind) {
            total += Number(match[1]);
            seen = true;
        }
    }
    return seen ? total : null;
}

/**
 * Passing tests inside every block titled `title`: the lines below the title
 * up to the next spec line that is not indented deeper than it, so nested
 * suites count and a sibling suite's tests do not.
 * @returns {{ found: boolean, passing: number }}
 */
function passingTestsInSuite(lines, title) {
    let found = false;
    let passing = 0;
    for (let i = 0; i < lines.length; i++) {
        const titleIndent = indentOf(lines[i]);
        if (titleIndent < SPEC_INDENT || lines[i].trim() !== title) {
            continue;
        }
        found = true;
        for (let j = i + 1; j < lines.length; j++) {
            if (lines[j].trim() === '' || indentOf(lines[j]) < SPEC_INDENT) {
                continue;
            }
            if (indentOf(lines[j]) <= titleIndent) {
                break;
            }
            if (PASSING_TEST_LINE.test(lines[j])) {
                passing += 1;
            }
        }
    }
    return { found, passing };
}

/**
 * @param {string} log captured output of `npm test`
 * @param {string[]} [requiredSuites]
 * @returns {{ ok: boolean, problems: string[], passing: number | null, failing: number,
 *             pending: number, suites: Array<{ title: string, found: boolean, passing: number }> }}
 */
export function evaluateHostLaneLog(log, requiredSuites = REQUIRED_SUITES) {
    const lines = log.replace(ANSI_ESCAPE, '').split(/\r?\n/);
    const passing = sumSummary(lines, 'passing');
    const failing = sumSummary(lines, 'failing') ?? 0;
    const pending = sumSummary(lines, 'pending') ?? 0;
    const problems = [];

    if (passing === null) {
        problems.push(
            'no mocha summary ("N passing") in the output: the extension host stopped before mocha reported, ' +
            'so nothing is proven even when the exit code was 0'
        );
    } else if (passing === 0) {
        problems.push('mocha reported 0 passing tests');
    }
    if (failing > 0) {
        problems.push(`mocha reported ${failing} failing test${failing === 1 ? '' : 's'}`);
    }

    const suites = requiredSuites.map(title => ({ title, ...passingTestsInSuite(lines, title) }));
    // A run that died before mocha reported has one finding, the missing summary;
    // listing every suite as absent as well would point at the wrong cause.
    for (const suite of passing === null ? [] : suites) {
        if (!suite.found) {
            problems.push(
                `required suite "${suite.title}" is not in the output: the lane no longer selects it, ` +
                'or it was renamed (update REQUIRED_SUITES in scripts/ci/check-host-lane-log.mjs)'
            );
        } else if (suite.passing === 0) {
            problems.push(`required suite "${suite.title}" ran no passing test (skipped or pending only)`);
        }
    }

    return { ok: problems.length === 0, problems, passing, failing, pending, suites };
}

/**
 * @param {{ logPath: string, requiredSuites?: string[], out?: (line: string) => void }} options
 * @returns {number} process exit code; an unreadable log throws, which the CLI reports as a failure
 */
export function run(options) {
    const out = options.out ?? console.log;
    const verdict = evaluateHostLaneLog(fs.readFileSync(options.logPath, 'utf8'), options.requiredSuites);

    if (verdict.ok) {
        out(`Extension host lane OK: ${verdict.passing} passing, ${verdict.pending} pending, 0 failing.`);
        for (const suite of verdict.suites) {
            out(`  ${suite.title}: ${suite.passing} passing`);
        }
        return 0;
    }
    out('Extension host lane is not proven:');
    for (const problem of verdict.problems) {
        out(`  - ${problem}`);
    }
    return 1;
}

const invokedAsScript = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedAsScript) {
    const logPath = process.argv[2];
    if (!logPath) {
        console.error('Usage: node scripts/ci/check-host-lane-log.mjs <saved-lane-output>');
        process.exitCode = 2;
    } else {
        try {
            process.exitCode = run({ logPath });
        } catch (error) {
            console.error(`Cannot read the lane output ${logPath}: ${error instanceof Error ? error.message : error}`);
            process.exitCode = 1;
        }
    }
}
