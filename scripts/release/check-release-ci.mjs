import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// An ancestor of main may never have been its tip. Only CI from a push of
// this very commit runs the dependency policy and both test lanes we require.
export async function checkReleaseCi(repository, commit, token, request = fetch) {
    if (!token) throw new Error('GH_TOKEN is required to check release CI.');
    if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !/^[0-9a-f]{40}$/.test(commit)) {
        throw new Error('Invalid release repository or commit.');
    }

    const url = new URL(`https://api.github.com/repos/${repository}/actions/workflows/ci.yml/runs`);
    url.search = new URLSearchParams({ branch: 'main', event: 'push', head_sha: commit, per_page: '100' });
    const response = await request(url, {
        headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) throw new Error(`Cannot verify release CI (HTTP ${response.status}).`);

    // Never filter for success in the request: a newer failed or pending run
    // must outrank an earlier green run. Reject a partial page rather than
    // assuming an undocumented ordering or polling through a rate limit.
    const { total_count: count, workflow_runs: runs } = await response.json();
    if (!Array.isArray(runs) || runs.length === 0 || runs.length !== count) {
        throw new Error(`No complete CI history for ${commit} on main.`);
    }
    let latest;
    const seen = new Set();
    for (const run of runs) {
        if (run?.repository?.full_name !== repository || run.head_repository?.full_name !== repository ||
            run.path !== '.github/workflows/ci.yml' || run.head_sha !== commit ||
            run.event !== 'push' || run.head_branch !== 'main' ||
            !Number.isSafeInteger(run.run_number) || run.run_number <= 0 || seen.has(run.run_number)) {
            throw new Error('Unexpected CI run in release evidence.');
        }
        seen.add(run.run_number);
        if (!latest || run.run_number > latest.run_number) latest = run;
    }
    if (latest.status !== 'completed' || latest.conclusion !== 'success') {
        throw new Error(`Main CI run #${latest.run_number} is not successful. Re-run the release after CI passes.`);
    }
    return latest.run_number;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const { GITHUB_REPOSITORY, GITHUB_SHA, GH_TOKEN } = process.env;
    if (!/^[0-9a-f]{40}$/.test(GITHUB_SHA)) throw new Error('Expected a full GITHUB_SHA.');
    // Peel annotated tags before matching the workflow run's head SHA.
    const commit = execFileSync('git', ['rev-parse', '--verify', `${GITHUB_SHA}^{commit}`], { encoding: 'utf8' }).trim();
    const number = await checkReleaseCi(GITHUB_REPOSITORY, commit, GH_TOKEN);
    console.log(`Main CI run #${number} passed for ${commit}.`);
}
