import * as assert from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { pathToFileURL } from 'url';

/**
 * Keeps the machine that produced a file out of the repository (#166).
 *
 * Every tracked text file is checked for a user-profile path (the account
 * name sits in it), and the generated assurance evidence is held to the
 * stricter rule that it names no absolute path at all except the Windows
 * Program Files install of Node, plus no host name. The pre-release scan for
 * "local user paths" used to be a manual `git grep` whose matches had to be
 * judged again every time; the matches that are deliberate now live in
 * DELIBERATE, each with its reason.
 *
 * Writing a new generator? Pass what it writes through
 * scripts/assurance/redact-host-identity.mjs (see hostIdentityRedaction.test.ts).
 */

const repoRoot = path.resolve(__dirname, '../..');
const EVIDENCE_DIRECTORY = '.kiro/specs/domain-verification-assurance/evidence/runs/latest/';

/**
 * Tracked files that keep a profile-shaped path on purpose. Each entry needs
 * a reason, and must still match - an entry that no longer matches is stale
 * and fails the second test, so this list cannot outlive what it excuses.
 */
const DELIBERATE: ReadonlyMap<string, string> = new Map([
    ['CHANGELOG.md', 'an old release note quotes the 8.3 short-name example of #24; published release notes are not rewritten'],
    ['src/sync/FileWatcher.ts', 'the comment that explains #24 quotes the same 8.3 example, the short form of a generic account name'],
    ['src/test/WindowsProxyEnvironment.test.ts', 'fixture: a made-up profile path that %USERPROFILE% expands to'],
    ['src/test/CredentialConsentAllUrls.test.ts', 'fixture: made-up POSIX workspace folders used as consent keys'],
    ['src/test/core/TargetOwnershipStore.hostScope.test.ts', 'fixture: made-up POSIX home folders of two users whose targets must not be mixed up'],
    ['src/test/remediation/CredentialConsentKey.test.ts', 'fixture: made-up POSIX workspace folders used as consent keys'],
    ['src/test/hostIdentityRedaction.test.ts', 'fixtures: made-up paths the redactor has to rewrite']
]);

interface TrackedFile {
    file: string;
    text: string;
}

let findProfilePaths: (text: string) => string[];
let tracked: TrackedFile[] | undefined;

function readTrackedTextFiles(): TrackedFile[] | undefined {
    let listing: Buffer;
    try {
        listing = execFileSync('git', ['ls-files', '-z'], { cwd: repoRoot, maxBuffer: 64 * 1024 * 1024 });
    } catch {
        return undefined;
    }
    const files: TrackedFile[] = [];
    for (const file of listing.toString('utf8').split('\0').filter(name => name !== '')) {
        let bytes: Buffer;
        try {
            bytes = fs.readFileSync(path.join(repoRoot, file));
        } catch {
            continue; // tracked, but deleted in this working tree
        }
        if (bytes.includes(0)) {
            continue; // binary
        }
        files.push({ file, text: bytes.toString('utf8') });
    }
    return files;
}

suite('tracked files carry no host identity', () => {
    suiteSetup(async () => {
        const moduleSpecifier = pathToFileURL(
            path.resolve(repoRoot, 'scripts/assurance/redact-host-identity.mjs')
        ).href;
        findProfilePaths = (await import(moduleSpecifier)).findProfilePaths;
        tracked = readTrackedTextFiles();
    });

    function trackedFiles(context: Mocha.Context): TrackedFile[] {
        if (tracked === undefined) {
            context.skip(); // not a git checkout: there is no list of tracked files to check
        }
        return tracked as TrackedFile[];
    }

    test('no user-profile path outside the deliberate list', function () {
        const leaks = trackedFiles(this)
            .filter(({ file }) => !DELIBERATE.has(file))
            .flatMap(({ file, text }) => findProfilePaths(text).map(found => `${file}: ${found}`));
        assert.deepStrictEqual(
            leaks,
            [],
            'A user-profile path names the account of whoever produced the file. Use a placeholder ' +
            '(~/, <account>), route a generator through scripts/assurance/redact-host-identity.mjs, ' +
            'or - for a path that has to stay - add the file to DELIBERATE with the reason.'
        );
    });

    test('every deliberate exception still has something to excuse', function () {
        const files = new Map(trackedFiles(this).map(({ file, text }) => [file, text]));
        for (const [file, reason] of DELIBERATE) {
            const text = files.get(file);
            assert.ok(text !== undefined, `${file} is not a tracked text file any more; drop it from DELIBERATE (${reason})`);
            assert.ok(findProfilePaths(text).length > 0, `${file} no longer holds a profile path; drop it from DELIBERATE (${reason})`);
        }
    });

    test('generated evidence names no absolute path but the Node install, and no host', function () {
        // A drive-letter path (one or two backslashes: raw or JSON-escaped), not a URL scheme or a word ending in a letter.
        const drivePath = /(?<![A-Za-z0-9])[A-Za-z]:(?:\\{1,2}|\/(?!\/))[^\s"']+/gu;
        const nodeInstall = /[A-Za-z]:\\{1,2}Program Files(?: \(x86\))?/giu;
        const evidence = trackedFiles(this).filter(({ file }) => file.startsWith(EVIDENCE_DIRECTORY));
        assert.ok(evidence.length > 100, `expected the committed evidence under ${EVIDENCE_DIRECTORY}, found ${evidence.length} files`);

        const stray: string[] = [];
        for (const { file, text } of evidence) {
            for (const found of text.replace(nodeInstall, '').match(drivePath) ?? []) {
                stray.push(`${file}: ${found}`);
            }
            for (const match of text.matchAll(/"host"\s*:\s*"([^"]*)"/gu)) {
                if (match[1] !== '<host>') {
                    stray.push(`${file}: host is ${JSON.stringify(match[1])}`);
                }
            }
        }
        assert.deepStrictEqual(stray, [], 'Evidence is generated on one machine and read on others: it must carry placeholders (<repo>, <tmp>, <home>, <host>), not that machine.');
    });
});
