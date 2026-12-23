// Runs before npm ci. npm's resolver cooldown alone cannot protect a lockfile
// produced by another client, including a Dependabot security update.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const minimumAge = 72 * 60 * 60 * 1000;

function packages(lock) {
    if (lock.lockfileVersion !== 3 || !lock.packages?.['']) {
        throw new Error('Expected an npm v3 lockfile with a root package');
    }
    const result = new Map();
    for (const [path, entry] of Object.entries(lock.packages)) {
        if (!path) continue;
        const name = entry.name ?? path.split('node_modules/').at(-1);
        const { version, resolved, integrity } = entry;
        if (!name || !version || !integrity || !resolved?.startsWith('https://registry.npmjs.org/')) {
            throw new Error(`Cannot verify npm package at ${path}`);
        }
        // A move caused by deduplication is not a new release. A change to the
        // tarball or integrity at the same version needs a fresh check.
        result.set(JSON.stringify([name, version, resolved, integrity]), { name, version, resolved, integrity });
    }
    return result;
}

function retryDelay(value, now) {
    if (!value) return 0;
    if (/^\d+$/.test(value)) return Number(value) * 1000;
    return Math.max(0, Date.parse(value) - now) || 0;
}

export async function checkReleaseAge(base, current, { now = Date.now, request = fetch, wait = sleep } = {}) {
    const started = now();
    const known = packages(base);
    const changed = new Map();
    for (const [id, entry] of packages(current)) {
        if (known.has(id)) continue;
        if (!changed.has(entry.name)) changed.set(entry.name, []);
        changed.get(entry.name).push(entry);
    }

    // Share rate limits across workers and fetch each package's dates only once.
    let resumeAt = 0;
    const controller = new AbortController();
    async function metadata(name) {
        for (let attempt = 0; ; attempt++) {
            while (resumeAt > now()) await wait(resumeAt - now(), undefined, { signal: controller.signal });
            const url = 'https://registry.npmjs.org/' + encodeURIComponent(name);
            const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
            const response = await request(url, { redirect: 'error', signal });
            if (response.ok) return response.json();
            await response.body?.cancel();
            if (attempt >= 2 || (response.status !== 429 && response.status < 500)) {
                throw new Error(`npm registry returned ${response.status} for ${name}`);
            }
            const delay = retryDelay(response.headers.get('retry-after'), now());
            if (delay > 60000) throw new Error('npm registry requested a wait longer than 60 seconds');
            resumeAt = Math.max(resumeAt, now() + Math.max(delay, 1000 * 2 ** attempt) + Math.random() * 500);
        }
    }

    const queue = changed.entries();
    const failures = [];
    async function worker() {
        for (const [name, entries] of queue) {
            const data = await metadata(name);
            for (const { version, resolved, integrity } of entries) {
                const dist = data.versions?.[version]?.dist;
                const timestamp = data.time?.[version];
                const published = Date.parse(timestamp);
                if (!Number.isFinite(published) || new Date(published).toISOString() !== timestamp ||
                    dist?.tarball !== resolved || dist?.integrity !== integrity) {
                    failures.push(`${name}@${version} has unverifiable registry metadata`);
                } else if (published + minimumAge > started) {
                    failures.push(`${name}@${version} is too new until ${new Date(published + minimumAge).toISOString()}`);
                }
            }
        }
    }
    try {
        await Promise.all(Array.from({ length: Math.min(4, changed.size) }, worker));
    } finally {
        controller.abort();
    }
    if (failures.length) throw new Error(failures.sort().join('\n'));
    return changed.size;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const sha = process.env.BASE_SHA;
    if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error('Expected a full BASE_SHA');
    const base = /^0+$/.test(sha) ? { lockfileVersion: 3, packages: { '': {} } } : JSON.parse(
        execFileSync('git', ['show', `${sha}:package-lock.json`], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
    );
    const count = await checkReleaseAge(base, JSON.parse(readFileSync('package-lock.json', 'utf8')));
    console.log(`npm release age OK: checked ${count} changed package names against the 72-hour minimum.`);
}
