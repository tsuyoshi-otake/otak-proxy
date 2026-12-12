import * as assert from 'assert';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';

/**
 * Tests for scripts/assurance/redact-host-identity.mjs - the gate every
 * assurance evidence writer passes its text through, so the committed
 * evidence names neither the developer's machine nor their account (#166).
 *
 * The module is plain ESM under scripts/ because the assurance scripts run
 * without `tsc` (see releaseRef.test.ts for the same pattern). The sample
 * paths below are fixtures for the redactor, not real locations.
 */

interface Root {
    root: string;
    token: string;
}

interface Identity {
    roots: Root[];
    hostname: string;
}

interface RedactionModule {
    PLACEHOLDERS: { repo: string; tmp: string; home: string; host: string };
    hostIdentity: (options?: { repoRoot?: string }) => Identity;
    isRedactableRoot: (root: string) => boolean;
    isIdentifyingHostname: (hostname: string) => boolean;
    redactHostIdentity: (text: string, identity?: Identity) => string;
    findProfilePaths: (text: string) => string[];
    findDrivePaths: (text: string) => string[];
}

const repoRoot = path.resolve(__dirname, '../..');

// A machine the redactor has to describe: a checkout outside the profile, a
// temp directory spelled both in long and 8.3 form, a home, a POSIX checkout.
const identity: Identity = {
    roots: [
        { root: 'D:\\work\\otak-proxy', token: '<repo>' },
        { root: 'C:\\Users\\alice\\AppData\\Local\\Temp', token: '<tmp>' },
        { root: 'C:\\Users\\ALICE~1\\AppData\\Local\\Temp', token: '<tmp>' },
        { root: 'C:\\Users\\alice', token: '<home>' },
        { root: '/srv/build/otak-proxy', token: '<repo>' }
    ],
    hostname: 'alice-pc01'
};

let mod: RedactionModule;

function redact(text: string, who: Identity = identity): string {
    return mod.redactHostIdentity(text, who);
}

suite('host identity redaction', () => {
    suiteSetup(async () => {
        const moduleSpecifier = pathToFileURL(
            path.resolve(repoRoot, 'scripts/assurance/redact-host-identity.mjs')
        ).href;
        mod = await import(moduleSpecifier);
    });

    test('replaces the checkout whatever the separator style, including JSON-escaped text', () => {
        assert.strictEqual(redact('D:\\work\\otak-proxy\\formal\\A.cfg'), '<repo>\\formal\\A.cfg');
        assert.strictEqual(redact('D:/work/otak-proxy/formal/A.cfg'), '<repo>/formal/A.cfg');
        assert.strictEqual(redact('d:\\WORK\\Otak-Proxy\\formal'), '<repo>\\formal');
        // A raw .json file spells every backslash twice.
        assert.strictEqual(redact('"D:\\\\work\\\\otak-proxy\\\\formal\\\\A.cfg"'), '"<repo>\\\\formal\\\\A.cfg"');
        assert.strictEqual(redact('cwd=/srv/build/otak-proxy/formal'), 'cwd=<repo>/formal');
    });

    test('names the temp directory in both its long and its 8.3 spelling <tmp>, not <home>', () => {
        // The temp directory lives inside the home: the longer root has to win.
        assert.strictEqual(
            redact('Parsing file C:\\Users\\alice\\AppData\\Local\\Temp\\Naturals.tla'),
            'Parsing file <tmp>\\Naturals.tla'
        );
        assert.strictEqual(
            redact('-metadir C:\\Users\\ALICE~1\\AppData\\Local\\Temp\\run-x\\states'),
            '-metadir <tmp>\\run-x\\states'
        );
    });

    test('replaces the home and keeps what lies below it', () => {
        assert.strictEqual(
            redact('C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\npm\\bin\\npm-cli.js'),
            '<home>\\AppData\\Roaming\\npm\\node_modules\\npm\\bin\\npm-cli.js'
        );
    });

    test('does not rewrite a sibling whose name only starts like a known root', () => {
        for (const sample of [
            'D:\\work\\otak-proxy-fork\\x',
            'D:\\work\\otak-proxy.git\\x',
            'D:\\work\\otak-proxy2'
        ]) {
            assert.strictEqual(redact(sample), sample);
        }
        // ...but a sentence that ends right after the root still matches it.
        assert.strictEqual(redact('built in D:\\work\\otak-proxy.'), 'built in <repo>.');
    });

    test('catches a profile the machine does not know about', () => {
        const cases: Array<[string, string]> = [
            ['C:\\Users\\bob\\AppData\\Local', '<home>\\AppData\\Local'],
            ['c:/users/bob/AppData', '<home>/AppData'],
            ['"C:\\\\Users\\\\bob\\\\x"', '"<home>\\\\x"'],
            ['C:\\Users\\BOB~1\\x', '<home>\\x'],
            ['C:\\Users\\john.doe\\x', '<home>\\x'],
            ['C:\\Users\\\u5c71\u7530\\x', '<home>\\x'],
            // npm lives outside the checkout, so a path relative to it climbs into the profile.
            ['..\\..\\..\\Users\\bob\\AppData\\Roaming\\npm', '<home>\\AppData\\Roaming\\npm'],
            ['../../Users/bob/x', '<home>/x'],
            ['/home/bob/src/x', '<home>/src/x'],
            ['/Users/bob/src/x', '<home>/src/x'],
            ['/c/Users/bob/src/x', '<home>/src/x']
        ];
        for (const [input, expected] of cases) {
            assert.strictEqual(redact(input), expected, input);
        }
    });

    test('redacts a path that follows a JSON-escaped newline, tab or control character', () => {
        // JSON.stringify writes those as a backslash and a letter (\n) or four hex digits (\u001b). Read as
        // text, that is the end of a name that happens to end in "n", which hid every path at the start of a
        // captured output line (#166, review of the first version).
        const samples: Array<[string, string]> = [
            ['C:\\Users\\alice\\project\\index.js', '<home>\\project\\index.js'],
            ['C:\\Users\\alice\\AppData\\Local\\Temp\\run-1\\out.log', '<tmp>\\run-1\\out.log'],
            ['C:\\Users\\bob\\project\\index.js', '<home>\\project\\index.js'],
            ['D:\\work\\otak-proxy\\formal\\A.cfg', '<repo>\\formal\\A.cfg'],
            ['/home/bob/work/x.js', '<home>/work/x.js'],
            ['/srv/build/otak-proxy/formal/A.cfg', '<repo>/formal/A.cfg']
        ];
        for (const separator of ['\n', '\r\n', '\t', '\b', '\f', '\u001b']) {
            for (const [sample, expected] of samples) {
                const label = `${JSON.stringify(separator)} then ${sample}`;
                const json = JSON.stringify({ tail: `first${separator}${sample}${separator}last` });
                assert.ok(mod.findProfilePaths(json).length > 0 || sample.startsWith('D:') || sample.startsWith('/srv'), label);
                const redacted = redact(json);
                assert.deepStrictEqual(JSON.parse(redacted), { tail: `first${separator}${expected}${separator}last` }, label);
            }
        }
    });

    test('does not read a JSON escape in the middle of a word as the start of a path', () => {
        // The escape has to be the character right before the path: a letter before it is still a longer name.
        for (const sample of [
            JSON.stringify('a\nsrc/home/bob/x.ts'),
            JSON.stringify('a\tsrc/Users/bob/list.tsx'),
            JSON.stringify({ doc: 'see\nthe /tmp/home/x' })
        ]) {
            assert.strictEqual(redact(sample), sample);
            assert.deepStrictEqual(mod.findProfilePaths(sample), [], sample);
        }
    });

    test('leaves paths alone that identify nobody', () => {
        for (const sample of [
            'C:\\Program Files\\nodejs\\node.exe',
            '"C:\\\\Program Files\\\\nodejs\\\\node.exe"',
            '/usr/bin/node',
            '/tmp/home/x',
            'src/home/bob/x',
            '%USERPROFILE%\\.npmrc',
            '~/tmp/work',
            'C:\\Users\\<account>\\AppData',
            'C:/Users/...',
            'out\\test\\assurance\\DomainOracle.examples.test.js',
            'http://proxy.example:8080'
        ]) {
            assert.strictEqual(redact(sample), sample);
        }
    });

    test('replaces the host name only as a whole word', () => {
        assert.strictEqual(redact('"host": "alice-pc01"'), '"host": "<host>"');
        assert.strictEqual(redact('on ALICE-PC01.'), 'on <host>.');
        assert.strictEqual(redact('alice-pc01-extra xalice-pc01 alice-pc012'), 'alice-pc01-extra xalice-pc01 alice-pc012');
    });

    test('ignores a host name too short to be told apart from ordinary words', () => {
        const shortHost: Identity = { roots: [], hostname: 'pc1' };
        assert.strictEqual(redact('pc1 and pc1', shortHost), 'pc1 and pc1');
        assert.strictEqual(redact('anything', { roots: [], hostname: '' }), 'anything');
    });

    test('does not search free text for a host name that is also an ordinary word', () => {
        // A machine can be called "true", "null" or "unit". Searched for as a whole word, that name rewrote the JSON
        // literals and the id of a check in the very evidence it was meant to clean (#166, review of the first version).
        const report = {
            passed: true,
            error: null,
            host: 'whatever',
            checks: [{ id: 'unit', ok: false }],
            note: 'unit tests ran on localhost under a runner'
        };
        const json = JSON.stringify(report);
        for (const hostname of ['true', 'null', 'unit', 'localhost', 'runner', 'Test', 'UBUNTU']) {
            assert.deepStrictEqual(JSON.parse(redact(json, { roots: [], hostname })), { ...report, host: '<host>' }, hostname);
        }
        assert.deepStrictEqual(
            ['DESKTOP-4F2K9Q1', 'fv-az123-456', 'laptop.local', 'ip_10_0_0_1', 'alice-pc01'].map(mod.isIdentifyingHostname),
            [true, true, true, true, true]
        );
        assert.deepStrictEqual(
            ['unit', 'true', 'null', 'localhost', 'runner', 'pc1', 'a-b', ''].map(mod.isIdentifyingHostname),
            [false, false, false, false, false, false, false, false]
        );
    });

    test('redacts the host field whatever the machine is called, and the name of a machine that has one', () => {
        // The field is how evidence names the machine; a file written elsewhere may name another machine.
        assert.strictEqual(redact('{"host":"ubuntu","a":1}', { roots: [], hostname: 'someother-host9' }), '{"host":"<host>","a":1}');
        assert.strictEqual(redact('{"host" : "x\\"y"}', { roots: [], hostname: '' }), '{"host" : "<host>"}');
        assert.strictEqual(redact('{"host":null,"hostname":"keep"}', { roots: [], hostname: '' }), '{"host":null,"hostname":"keep"}');
        const named: Identity = { roots: [], hostname: 'DESKTOP-4F2K9Q1' };
        assert.strictEqual(
            redact(JSON.stringify({ host: 'DESKTOP-4F2K9Q1', log: 'started on DESKTOP-4F2K9Q1\nfinished' }), named),
            JSON.stringify({ host: '<host>', log: 'started on <host>\nfinished' })
        );
    });

    test('is idempotent and leaves clean text untouched', () => {
        const mixed = [
            'D:\\work\\otak-proxy\\a',
            'C:\\Users\\alice\\AppData\\Local\\Temp\\t',
            '..\\..\\Users\\bob\\x',
            '/home/bob/x',
            'alice-pc01'
        ].join('\n');
        const once = redact(mixed);
        assert.strictEqual(redact(once), once);
        assert.ok(!/alice|bob|work\\otak/iu.test(once), once);
        const clean = 'TLC2 Version 2.19\nModel checking completed. No error has been found.\n';
        assert.strictEqual(redact(clean), clean);
    });

    test('refuses roots too broad to be an identity', () => {
        for (const broad of ['', '/', 'C:\\', 'C:', '/tmp', '\\']) {
            assert.strictEqual(mod.isRedactableRoot(broad), false, JSON.stringify(broad));
        }
        for (const narrow of ['/home/alice', 'C:\\Users', 'D:\\work\\otak-proxy', '\\\\server\\share']) {
            assert.strictEqual(mod.isRedactableRoot(narrow), true, narrow);
        }
        const sample = 'cd /tmp && ls /';
        assert.strictEqual(redact(sample, { roots: [{ root: '/', token: '<repo>' }, { root: '/tmp', token: '<tmp>' }], hostname: '' }), sample);
    });

    test('treats regular-expression characters in a root literally', () => {
        const odd: Identity = { roots: [{ root: 'E:\\a+b\\(x)\\repo', token: '<repo>' }], hostname: '' };
        assert.strictEqual(redact('E:\\a+b\\(x)\\repo\\f', odd), '<repo>\\f');
        assert.strictEqual(redact('E:\\aab\\(x)\\repo\\f', odd), 'E:\\aab\\(x)\\repo\\f');
    });

    test('findProfilePaths reports exactly what the profile rule would rewrite', () => {
        const text = 'a C:\\Users\\bob\\x b /home/bob/y c ..\\..\\Users\\bob d C:\\Program Files\\n e C:/Users/...';
        assert.deepStrictEqual(mod.findProfilePaths(text), ['C:\\Users\\bob', '..\\..\\Users\\bob', '/home/bob']);
        assert.deepStrictEqual(mod.findProfilePaths('nothing to see'), []);
    });

    test('findDrivePaths reports a drive-letter path, JSON-escaped or not, and no URL', () => {
        assert.deepStrictEqual(mod.findDrivePaths('a D:\\data\\f.txt b C:/x/y c'), ['D:\\data\\f.txt', 'C:/x/y']);
        assert.deepStrictEqual(mod.findDrivePaths('"D:\\\\data\\\\f.txt"'), ['D:\\\\data\\\\f.txt']);
        // A path at the start of a captured output line, after the escaped newline.
        assert.deepStrictEqual(mod.findDrivePaths(JSON.stringify({ tail: 'first\nE:\\data\\f.txt' })), ['E:\\\\data\\\\f.txt']);
        assert.deepStrictEqual(mod.findDrivePaths('see https://example.com/a and file:///etc/hosts and x:/'), []);
    });

    test('hostIdentity() describes the machine it runs on', () => {
        const described = mod.hostIdentity({ repoRoot });
        const tokens = new Map(described.roots.map(entry => [entry.root, entry.token]));
        assert.strictEqual(tokens.get(repoRoot), mod.PLACEHOLDERS.repo);
        assert.strictEqual(described.hostname, os.hostname());
        for (const [directory, token] of [[os.homedir(), mod.PLACEHOLDERS.home], [os.tmpdir(), mod.PLACEHOLDERS.tmp]]) {
            if (mod.isRedactableRoot(directory)) {
                assert.strictEqual(tokens.get(directory), token, directory);
            }
        }
        // What it describes is what it then removes, unless the checkout is a one-segment directory
        // (a container that works in /app), which is deliberately never rewritten.
        const sample = `${repoRoot}${path.sep}formal${path.sep}A.cfg on ${os.hostname()}`;
        const redacted = mod.redactHostIdentity(sample, described);
        if (mod.isRedactableRoot(repoRoot)) {
            assert.ok(!redacted.includes(repoRoot), redacted);
            assert.ok(redacted.startsWith('<repo>'), redacted);
        } else {
            assert.ok(redacted.startsWith(repoRoot), redacted);
        }
    });
});

/**
 * run-tla.mjs is the largest source of host paths in the committed evidence
 * (its command line, its metadir and the module paths TLC prints), so it is
 * exercised end to end against a stand-in for TLC that echoes the paths it
 * is given.
 */
function writeFakeTlc(directory: string): string {
    if (process.platform === 'win32') {
        const script = path.join(directory, 'fake-tlc.cmd');
        fs.writeFileSync(script, [
            '@echo off',
            'echo TLC2 Version fake-for-redaction-test',
            'echo Parsing file %~dp0Naturals.tla',
            'echo args %*',
            ''
        ].join('\r\n'));
        return script;
    }
    const script = path.join(directory, 'fake-tlc.sh');
    fs.writeFileSync(script, [
        '#!/bin/sh',
        'echo "TLC2 Version fake-for-redaction-test"',
        'echo "Parsing file $(dirname "$0")/Naturals.tla"',
        'echo "args $*"',
        ''
    ].join('\n'), { mode: 0o755 });
    return script;
}

function readTree(directory: string): Map<string, string> {
    const files = new Map<string, string>();
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) {
            for (const [name, text] of readTree(full)) {
                files.set(path.join(entry.name, name), text);
            }
        } else {
            files.set(entry.name, fs.readFileSync(full, 'utf8'));
        }
    }
    return files;
}

suite('run-tla evidence', function () {
    this.timeout(90_000);

    suiteSetup(async () => {
        const moduleSpecifier = pathToFileURL(
            path.resolve(repoRoot, 'scripts/assurance/redact-host-identity.mjs')
        ).href;
        mod = await import(moduleSpecifier);
    });

    test('names neither the checkout, the home, the temp directory nor the host', () => {
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'otak-proxy-redact-'));
        try {
            // The generator redacts the temp directory its own process sees. A system temp directory such as /tmp
            // is one segment deep and is deliberately never rewritten (that would rewrite far more than one
            // machine's identity), so the child gets a temp directory of its own with two segments and is shown
            // nothing outside it. The test is about the writers, not about where this machine keeps temp files.
            const childTmp = path.join(workDir, 'tmp');
            const evidenceDir = path.join(childTmp, 'evidence');
            fs.mkdirSync(evidenceDir, { recursive: true });
            const result = spawnSync(process.execPath, [path.join(repoRoot, 'scripts/assurance/run-tla.mjs')], {
                cwd: repoRoot,
                env: {
                    ...process.env,
                    TEMP: childTmp,
                    TMP: childTmp,
                    TMPDIR: childTmp,
                    OTAK_PROXY_TLC_CMD: writeFakeTlc(childTmp),
                    OTAK_PROXY_ASSURANCE_EVIDENCE_DIR: evidenceDir
                },
                encoding: 'utf8',
                timeout: 80_000
            });
            // The stand-in never completes a model, so the run reports failed
            // models; what this test reads is what the run wrote.
            assert.ok(result.stdout.includes('tlc-runs=10'), `${result.stdout}\n${result.stderr}`);

            const written = readTree(evidenceDir);
            assert.ok(written.has('tla.json'), [...written.keys()].join(', '));
            assert.ok(written.has('tla.md'));
            assert.strictEqual([...written.keys()].filter(name => name.startsWith('tla' + path.sep)).length, 10);

            // What the redactor is meant to remove: every root it can rewrite, the directory above the child's
            // temp directory (which holds this test's own files), and a host name that names one machine.
            const identifying = [repoRoot, os.homedir(), workDir, childTmp]
                .filter(directory => mod.isRedactableRoot(directory))
                .concat(mod.isIdentifyingHostname(os.hostname()) ? [os.hostname()] : [])
                .filter(value => value.length >= 4);
            for (const [name, text] of written) {
                const flat = text.replace(/\\\\/gu, '\\').toLowerCase();
                for (const value of identifying) {
                    assert.ok(!flat.includes(value.toLowerCase()), `${name} still names ${value}`);
                }
                assert.deepStrictEqual(mod.findProfilePaths(text), [], name);
            }
            // The placeholders are what makes the evidence still readable.
            if (mod.isRedactableRoot(repoRoot)) {
                assert.ok(written.get('tla.json')!.includes('<repo>'), 'tla.json keeps the config path relative to <repo>');
            }
            const log = written.get(path.join('tla', 'TLC-LIFECYCLE-SMALL.log'))!;
            assert.ok(log.includes('Parsing file <tmp>'), `the module path TLC printed is relative to <tmp>: ${log.slice(0, 300)}`);
        } finally {
            fs.rmSync(workDir, { recursive: true, force: true });
        }
    });
});
