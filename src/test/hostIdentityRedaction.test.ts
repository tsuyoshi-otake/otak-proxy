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
    redactHostIdentity: (text: string, identity?: Identity) => string;
    findProfilePaths: (text: string) => string[];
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
        // What it describes is what it then removes.
        const sample = `${repoRoot}${path.sep}formal${path.sep}A.cfg on ${os.hostname()}`;
        const redacted = mod.redactHostIdentity(sample, described);
        assert.ok(!redacted.includes(repoRoot), redacted);
        assert.ok(redacted.startsWith('<repo>'), redacted);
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
            const evidenceDir = path.join(workDir, 'evidence');
            const result = spawnSync(process.execPath, [path.join(repoRoot, 'scripts/assurance/run-tla.mjs')], {
                cwd: repoRoot,
                env: {
                    ...process.env,
                    OTAK_PROXY_TLC_CMD: writeFakeTlc(workDir),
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

            const identifying = [repoRoot, os.homedir(), workDir, os.hostname()]
                .concat(mod.isRedactableRoot(os.tmpdir()) ? [os.tmpdir()] : [])
                .filter(value => value.length >= 4);
            for (const [name, text] of written) {
                const flat = text.replace(/\\\\/gu, '\\').toLowerCase();
                for (const value of identifying) {
                    assert.ok(!flat.includes(value.toLowerCase()), `${name} still names ${value}`);
                }
                assert.deepStrictEqual(mod.findProfilePaths(text), [], name);
            }
            // The placeholders are what makes the evidence still readable.
            assert.ok(written.get('tla.json')!.includes('<repo>'), 'tla.json keeps the config path relative to <repo>');
            assert.ok(written.get(path.join('tla', 'TLC-LIFECYCLE-SMALL.log'))!.includes('Parsing file '));
        } finally {
            fs.rmSync(workDir, { recursive: true, force: true });
        }
    });
});
