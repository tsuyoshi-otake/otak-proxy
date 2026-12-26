import * as assert from 'node:assert';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

suite('Release CI gate (#193)', () => {
    const repository = 'owner/example';
    const commit = 'a'.repeat(40);
    const run = {
        repository: { full_name: repository },
        head_repository: { full_name: repository },
        head_sha: commit,
        head_branch: 'main',
        path: '.github/workflows/ci.yml',
        event: 'push',
        run_number: 12,
        status: 'completed',
        conclusion: 'success'
    };
    type Request = (url: URL, options: RequestInit) => Promise<Response>;
    let check: (repo: string, sha: string, token: string, request: Request) => Promise<number>;

    suiteSetup(async () => {
        const script = path.resolve(__dirname, '../../scripts/release/check-release-ci.mjs');
        check = (await import(pathToFileURL(script).href)).checkReleaseCi;
    });

    function verify(runs: unknown[], count = runs.length) {
        return check(repository, commit, 'fixture', async () =>
            Response.json({ total_count: count, workflow_runs: runs }));
    }

    test('requests the exact workflow, commit and main push without filtering out failures', async () => {
        const number = await check(repository, commit, 'fixture', async (url, options) => {
            assert.strictEqual(url.origin, 'https://api.github.com');
            assert.strictEqual(url.pathname, '/repos/owner/example/actions/workflows/ci.yml/runs');
            assert.deepStrictEqual(Object.fromEntries(url.searchParams), {
                branch: 'main', event: 'push', head_sha: commit, per_page: '100'
            });
            assert.strictEqual(new Headers(options.headers).get('Authorization'), 'Bearer fixture');
            assert.strictEqual(options.redirect, 'error');
            assert.ok(options.signal);
            return Response.json({ total_count: 1, workflow_runs: [run] });
        });
        assert.strictEqual(number, run.run_number);
    });

    test('an old success cannot hide a newer failed or incomplete run, in either order', async () => {
        for (const change of [
            { conclusion: 'failure' }, { conclusion: 'cancelled' }, { conclusion: 'skipped' },
            { status: 'queued', conclusion: null }, { status: 'in_progress', conclusion: 'success' }
        ]) {
            const newer = { ...run, run_number: 13, ...change };
            await assert.rejects(verify([run, newer]), /not successful/);
            await assert.rejects(verify([newer, run]), /not successful/);
        }
        assert.strictEqual(await verify([{ ...run, run_number: 11, conclusion: 'failure' }, run]), 12);
    });

    test('a successful run from a different source cannot authorize publication', async () => {
        for (const change of [
            { head_sha: 'b'.repeat(40) }, { head_branch: 'feature' }, { event: 'pull_request' },
            { path: '.github/workflows/other.yml' }, { repository: { full_name: 'another/example' } },
            { head_repository: { full_name: 'fork/example' } }, { run_number: null }
        ]) {
            await assert.rejects(verify([{ ...run, ...change }]), /Unexpected CI run/);
        }
    });

    test('missing, truncated or inaccessible evidence fails closed', async () => {
        await assert.rejects(verify([]), /No complete CI history/);
        await assert.rejects(verify([run], 2), /No complete CI history/);
        await assert.rejects(verify([run, { ...run, conclusion: 'failure' }]), /Unexpected CI run/);
        await assert.rejects(check(repository, commit, 'fixture', async () => Response.json({})), /No complete CI history/);
        await assert.rejects(check(repository, commit, 'fixture', async () =>
            new Response('untrusted response', { status: 403 })), /HTTP 403/);
        await assert.rejects(check(repository, commit, '', async () => {
            throw new Error('unexpected request');
        }), /GH_TOKEN/);
    });
});
