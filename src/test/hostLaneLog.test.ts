import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';

/**
 * Tests for scripts/ci/check-host-lane-log.mjs - the CI gate that decides
 * whether a captured extension-host lane run proves anything. The logs are
 * built here in mocha's spec-reporter shape. The one contract test reads the
 * real test sources, so a renamed or moved required suite fails in the fast
 * unit lane instead of after a CI round trip.
 */

interface SuiteVerdict {
    title: string;
    found: boolean;
    passing: number;
}

interface HostLaneVerdict {
    ok: boolean;
    problems: string[];
    passing: number | null;
    failing: number;
    pending: number;
    suites: SuiteVerdict[];
}

interface HostLaneLogModule {
    REQUIRED_SUITES: string[];
    evaluateHostLaneLog: (log: string, requiredSuites?: string[]) => HostLaneVerdict;
    run: (options: { logPath: string; requiredSuites?: string[]; out?: (line: string) => void }) => number;
}

// Marks and escapes are built from code points so this file holds no literal
// symbol or control character.
const CHECK = '✔';
const WINDOWS_CHECK = '√';
const ESC = String.fromCharCode(27);

const REQUIRED = ['Suite A', 'Suite B'];

/** A top-level suite title (two spaces, as mocha's spec reporter prints it). */
const top = (title: string) => `  ${title}`;
/** A nested suite title: the same indentation as its parent's tests. */
const nested = (title: string, depth = 2) => `${'  '.repeat(depth)}${title}`;
const passed = (name: string, depth = 2) => `${'  '.repeat(depth)}${CHECK} ${name} (4ms)`;
const skipped = (name: string, depth = 2) => `${'  '.repeat(depth)}- ${name}`;

function healthyLog(): string[] {
    return [
        '',
        top('Suite A'),
        passed('first'),
        nested('inner suite'),
        passed('deep', 3),
        top('Suite B'),
        passed('second'),
        '',
        '  3 passing (2m)',
        '  1 pending',
        ''
    ];
}

function walk(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
        const entryPath = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(entryPath) : [entryPath];
    });
}

let mod: HostLaneLogModule;

suite('check-host-lane-log', () => {
    suiteSetup(async () => {
        const moduleSpecifier = pathToFileURL(
            path.resolve(__dirname, '../..', 'scripts/ci/check-host-lane-log.mjs')
        ).href;
        mod = await import(moduleSpecifier);
    });

    test('passes when mocha reported, nothing failed and every required suite ran', () => {
        const verdict = mod.evaluateHostLaneLog(healthyLog().join('\n'), REQUIRED);

        assert.deepStrictEqual(verdict.problems, []);
        assert.strictEqual(verdict.ok, true);
        assert.strictEqual(verdict.passing, 3);
        assert.strictEqual(verdict.failing, 0);
        assert.strictEqual(verdict.pending, 1);
        assert.deepStrictEqual(verdict.suites, [
            { title: 'Suite A', found: true, passing: 2 },
            { title: 'Suite B', found: true, passing: 1 }
        ]);
    });

    test('credits the tests of nested suites to the enclosing required suite', () => {
        const log = ['', top('Suite A'), nested('inner suite'), passed('only nested', 3),
            top('Suite B'), passed('b'), '', '  2 passing', ''];

        const verdict = mod.evaluateHostLaneLog(log.join('\n'), REQUIRED);

        assert.deepStrictEqual(verdict.problems, []);
        assert.strictEqual(verdict.suites[0].passing, 1);
    });

    test('does not credit a sibling suite\'s passing tests to a suite that only has skipped ones', () => {
        const log = ['', top('Suite A'), skipped('skipped test'), top('Suite B'), passed('b'),
            '', '  1 passing', '  1 pending', ''];

        const verdict = mod.evaluateHostLaneLog(log.join('\n'), REQUIRED);

        assert.strictEqual(verdict.ok, false);
        assert.deepStrictEqual(verdict.suites, [
            { title: 'Suite A', found: true, passing: 0 },
            { title: 'Suite B', found: true, passing: 1 }
        ]);
        assert.deepStrictEqual(verdict.problems, ['required suite "Suite A" ran no passing test (skipped or pending only)']);
    });

    test('fails with the single finding that nothing reported when the host died with exit code 0', () => {
        const log = [
            '[main 2026-12-11T13:39:14.096Z] Extension host with pid 4252 exited with code: 0, signal: unknown.',
            'Exit code:   0'
        ];

        const verdict = mod.evaluateHostLaneLog(log.join('\n'), REQUIRED);

        assert.strictEqual(verdict.ok, false);
        assert.strictEqual(verdict.passing, null);
        assert.strictEqual(verdict.problems.length, 1, `unexpected findings: ${verdict.problems.join(' | ')}`);
        assert.ok(/no mocha summary/.test(verdict.problems[0]));
    });

    test('fails on an empty log', () => {
        const verdict = mod.evaluateHostLaneLog('', REQUIRED);

        assert.strictEqual(verdict.ok, false);
        assert.ok(/no mocha summary/.test(verdict.problems[0]));
    });

    test('fails when mocha reports 0 passing tests', () => {
        const verdict = mod.evaluateHostLaneLog('  0 passing (1ms)\n', []);

        assert.strictEqual(verdict.ok, false);
        assert.deepStrictEqual(verdict.problems, ['mocha reported 0 passing tests']);
    });

    test('fails when any test failed, naming how many', () => {
        const several = mod.evaluateHostLaneLog([...healthyLog(), '  2 failing', ''].join('\n'), REQUIRED);
        const one = mod.evaluateHostLaneLog([...healthyLog(), '  1 failing', ''].join('\n'), REQUIRED);

        assert.strictEqual(several.ok, false);
        assert.strictEqual(several.failing, 2);
        assert.deepStrictEqual(several.problems, ['mocha reported 2 failing tests']);
        assert.deepStrictEqual(one.problems, ['mocha reported 1 failing test']);
    });

    test('fails when a required suite is absent from the output', () => {
        const log = ['', top('Suite A'), passed('first'), '', '  1 passing', ''];

        const verdict = mod.evaluateHostLaneLog(log.join('\n'), REQUIRED);

        assert.strictEqual(verdict.ok, false);
        assert.strictEqual(verdict.suites[1].found, false);
        assert.strictEqual(verdict.problems.length, 1);
        assert.ok(verdict.problems[0].includes('required suite "Suite B" is not in the output'));
    });

    test('a test title is not a suite title', () => {
        const log = ['', top('Suite A'), passed('Suite B'), '', '  1 passing', ''];

        const verdict = mod.evaluateHostLaneLog(log.join('\n'), ['Suite B']);

        assert.strictEqual(verdict.suites[0].found, false);
    });

    test('ignores host chatter between spec lines', () => {
        const log = ['', top('Suite A'), '[main 2026-12-11T13:39:14.096Z] update#setState idle', passed('first'),
            '[main 2026-12-11T13:39:15.000Z] more chatter', passed('second'),
            top('Suite B'), passed('b'), '', '  3 passing', ''];

        const verdict = mod.evaluateHostLaneLog(log.join('\n'), REQUIRED);

        assert.deepStrictEqual(verdict.problems, []);
        assert.strictEqual(verdict.suites[0].passing, 2);
    });

    test('reads colored, CRLF, Windows-marker output the same way as plain output', () => {
        const colored = healthyLog()
            .map(line => `${ESC}[0m${line.split(CHECK).join(`${ESC}[32m${WINDOWS_CHECK}${ESC}[0m`)}${ESC}[0m`)
            .join('\r\n');

        const verdict = mod.evaluateHostLaneLog(colored, REQUIRED);

        assert.deepStrictEqual(verdict.problems, []);
        assert.deepStrictEqual(verdict.suites.map(suiteVerdict => suiteVerdict.passing), [2, 1]);
        assert.strictEqual(verdict.passing, 3);
    });

    test('every required suite is declared by a test source that imports vscode, so no other lane runs it', () => {
        const testsDir = path.resolve(__dirname, '../..', 'src', 'test');
        // The quote classes keep both lane predicates from reading this pattern as
        // an import: they look for the literal text of one, so this file stays a unit test.
        const importsVscode = /from ['"]vscode['"]|require\(['"]vscode['"]\)/;
        const sources = walk(testsDir)
            .filter(file => file.endsWith('.test.ts'))
            .map(file => ({ file, text: fs.readFileSync(file, 'utf8') }));

        for (const title of mod.REQUIRED_SUITES) {
            const owners = sources.filter(source => source.text.includes(`suite('${title}'`));
            assert.ok(owners.length >= 1, `no test source declares suite('${title}'): update REQUIRED_SUITES`);
            for (const owner of owners) {
                assert.ok(
                    importsVscode.test(owner.text),
                    `${path.relative(testsDir, owner.file)} no longer imports vscode, so the unit lane runs ` +
                    `"${title}" and the host lane never prints it: drop it from REQUIRED_SUITES`
                );
            }
        }
    });

    test('run() prints the verdict, returns the exit code and throws on an unreadable log', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otak-host-lane-log-'));
        try {
            const goodLog = path.join(dir, 'good.log');
            const badLog = path.join(dir, 'bad.log');
            fs.writeFileSync(goodLog, healthyLog().join('\n'));
            fs.writeFileSync(badLog, [...healthyLog(), '  1 failing', ''].join('\n'));

            const good: string[] = [];
            assert.strictEqual(mod.run({ logPath: goodLog, requiredSuites: REQUIRED, out: line => good.push(line) }), 0);
            assert.deepStrictEqual(good, [
                'Extension host lane OK: 3 passing, 1 pending, 0 failing.',
                '  Suite A: 2 passing',
                '  Suite B: 1 passing'
            ]);

            const bad: string[] = [];
            assert.strictEqual(mod.run({ logPath: badLog, requiredSuites: REQUIRED, out: line => bad.push(line) }), 1);
            assert.deepStrictEqual(bad, [
                'Extension host lane is not proven:',
                '  - mocha reported 1 failing test'
            ]);

            assert.throws(
                () => mod.run({ logPath: path.join(dir, 'missing.log'), requiredSuites: REQUIRED, out: () => undefined }),
                /ENOENT/
            );
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
