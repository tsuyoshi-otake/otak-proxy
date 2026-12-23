import * as assert from 'assert';
import * as path from 'path';
import { pathToFileURL } from 'url';

interface Lock {
    lockfileVersion: number;
    packages: Record<string, object>;
}

interface Options {
    now: () => number;
    request: (url: string) => Promise<Response>;
    wait?: (delay: number) => Promise<void>;
}

const now = Date.UTC(2026, 10, 12);
const cutoff = now - 72 * 60 * 60 * 1000;
const name = '@scope/example';
const empty: Lock = { lockfileVersion: 3, packages: { '': {} } };

function dist(version: string, pkg = name) {
    return { tarball: `https://registry.npmjs.org/${pkg}/-/example-${version}.tgz`, integrity: 'fixture' };
}

function entry(version: string, pkg = name) {
    return { version, resolved: dist(version, pkg).tarball, integrity: 'fixture' };
}

function lock(packages: Lock['packages']): Lock {
    return { lockfileVersion: 3, packages: { '': {}, ...packages } };
}

function registry(published: number, version = '1.0.0', pkg = name) {
    return {
        versions: { [version]: { dist: dist(version, pkg) } },
        time: { [version]: new Date(published).toISOString() }
    };
}

suite('npm dependency release age (#186)', () => {
    let check: (base: Lock, current: Lock, options: Options) => Promise<number>;
    const current = lock({ [`node_modules/${name}`]: entry('1.0.0') });

    suiteSetup(async () => {
        const script = path.resolve(__dirname, '../../scripts/ci/check-npm-release-age.mjs');
        check = (await import(pathToFileURL(script).href)).checkReleaseAge;
    });

    test('allows exactly 72 hours and rejects one millisecond less', async () => {
        const run = (time: number) => check(empty, current, {
            now: () => now, request: async () => Response.json(registry(time))
        });
        assert.strictEqual(await run(cutoff), 1);
        await assert.rejects(run(cutoff + 1), /too new until/);
    });

    test('does not contact npm for moves or duplicates of an unchanged version', async () => {
        const moved = lock({ [`node_modules/parent/node_modules/${name}`]: entry('1.0.0') });
        assert.strictEqual(await check(current, moved, {
            now: () => now, request: async () => { throw new Error('unexpected network call'); }
        }), 0);
    });

    test('checks nested, aliased and optional packages once per name, including a second version', async () => {
        const packages = lock({
            [`node_modules/${name}`]: entry('1.0.0'),
            [`node_modules/parent/node_modules/${name}`]: entry('1.0.0'),
            'node_modules/alias': { name, ...entry('2.0.0'), optional: true }
        });
        const first = registry(cutoff);
        const second = registry(now, '2.0.0');
        const urls: string[] = [];
        await assert.rejects(check(empty, packages, {
            now: () => now,
            request: async url => {
                urls.push(url);
                return Response.json({
                    versions: { ...first.versions, ...second.versions }, time: { ...first.time, ...second.time }
                });
            }
        }), /example@2\.0\.0 is too new/);
        assert.deepStrictEqual(urls, ['https://registry.npmjs.org/%40scope%2Fexample']);
    });

    test('fails closed for missing or invalid dates, changed tarballs, and altered integrity', async () => {
        const valid = registry(cutoff);
        for (const time of [{}, { '1.0.0': 'invalid' }, { '1.0.0': '2020' }]) {
            await assert.rejects(check(empty, current, {
                now: () => now, request: async () => Response.json({ ...valid, time })
            }), /unverifiable/);
        }
        for (const field of ['resolved', 'integrity'] as const) {
            const changed = entry('1.0.0');
            changed[field] += '-changed';
            await assert.rejects(check(current, lock({ [`node_modules/${name}`]: changed }), {
                now: () => now, request: async () => Response.json(valid)
            }), /unverifiable/);
        }
    });

    test('honors Retry-After and bounds retries on repeated registry failures', async () => {
        let clock = now;
        const calls: number[] = [];
        const options = {
            now: () => clock,
            wait: async (delay: number) => { clock += Math.ceil(delay); },
            request: async () => {
                calls.push(clock);
                return new Response(null, { status: 429, headers: { 'Retry-After': '5' } });
            }
        };
        await assert.rejects(check(empty, current, options), /429/);
        assert.strictEqual(calls.length, 3);
        assert.ok(calls[1] - calls[0] >= 5000 && calls[2] - calls[1] >= 5000);
    });

    test('bounds parallel lookups and does not wait out a young release during a retry', async () => {
        let active = 0;
        let maximum = 0;
        const many = lock(Object.fromEntries(Array.from({ length: 10 }, (_, i) =>
            [`node_modules/pkg${i}`, entry('1.0.0', `pkg${i}`)])));
        assert.strictEqual(await check(empty, many, {
            now: () => now,
            request: async url => {
                maximum = Math.max(maximum, ++active);
                await new Promise(resolve => setImmediate(resolve));
                active--;
                return Response.json(registry(cutoff, '1.0.0', url.split('/').pop()));
            }
        }), 10);
        assert.ok(maximum > 1 && maximum <= 4);
        let clock = now;
        await assert.rejects(check(empty, current, {
            now: () => clock,
            wait: async delay => { clock += Math.ceil(delay); },
            request: async () => clock === now
                ? new Response(null, { status: 503, headers: { 'Retry-After': new Date(now + 5000).toUTCString() } })
                : Response.json(registry(cutoff + 1))
        }), /too new/);
        assert.ok(clock >= now + 5000);
    });
});
