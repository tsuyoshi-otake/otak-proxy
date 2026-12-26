import * as assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as fc from 'fast-check';
import { listPbtRecords, recordFromFastCheck } from './support/PbtLedger';
import { assertRecordedProperty, runAutoOffCalibration } from './support/PbtRunner';

suite('Assurance: property measurement (#194)', () => {
    test('explicit replay accepts legacy evidence and rejects a different failure at the same path', async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pbt-replay-'));
        try {
            const artifact = path.join(root, 'record.json');
            const result = await runAutoOffCalibration({ seed: 999983, numRuns: 1 });
            const record = recordFromFastCheck('PBT-CAL-001', result, 'calibration-v1', [], 'calibrated');
            const replay = async (data: typeof record) => {
                await fs.writeFile(artifact, JSON.stringify(data));
                return spawnSync(process.execPath, [
                    'scripts/assurance/run-pbt-replay.mjs', '--fixture', 'all', '--artifact', artifact
                ], {
                    encoding: 'utf8', timeout: 10000,
                    env: { ...process.env, OTAK_PROXY_ASSURANCE_EVIDENCE_DIR: root }
                });
            };
            const legacy = await replay({ ...record, tool: { ...record.tool, version: '4.x' }, failure: 'property failed' });
            assert.strictEqual(legacy.status, 0, legacy.stderr);
            assert.ok(legacy.stdout.includes(artifact));
            const mismatch = await replay({ ...record, failure: 'different error' });
            assert.strictEqual(mismatch.status, 1);
            assert.match(mismatch.stderr, /different failure/);
        } finally {
            await fs.rm(root, { recursive: true, force: true });
        }
    });

    test('an ordinary failure is recorded before rejecting and concurrent runs keep separate details', async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pbt-measure-'));
        try {
            const failing = fc.property(fc.integer(), async () => {
                throw new Error('failure marker password=privateMarker http://userMarker@example.test:8080');
            });
            const passing = fc.property(fc.constant(true), input => input);
            const outcomes = await Promise.allSettled([
                assertRecordedProperty('PBT-FAIL', failing, { seed: 17, numRuns: 3 }, 'fixture', [], root),
                assertRecordedProperty('PBT-PASS', passing, { seed: 23, numRuns: 4 }, 'fixture', [], root)
            ]);
            assert.strictEqual(outcomes[0].status, 'rejected');
            assert.strictEqual(outcomes[1].status, 'fulfilled');

            const records = await listPbtRecords(root);
            assert.strictEqual(records.length, 2);
            const failed = records.find(record => record.propertyId === 'PBT-FAIL');
            assert.ok(failed);
            assert.strictEqual(failed.status, 'failed');
            assert.strictEqual(failed.seed, 17);
            assert.ok(failed.path);
            assert.ok(failed.counterexample);
            assert.strictEqual(failed.tool.version, fc.__version);
            assert.match(failed.failure ?? '', /failure marker/);
            assert.doesNotMatch(JSON.stringify(failed), /privateMarker|userMarker|\.test\.js/);
            const passed = records.find(record => record.propertyId === 'PBT-PASS');
            assert.ok(passed);
            assert.strictEqual(passed.status, 'passed');
            assert.strictEqual(passed.seed, 23);
            assert.strictEqual(passed.numRuns, 4);
            assert.strictEqual(passed.failure, null);
        } finally {
            await fs.rm(root, { recursive: true, force: true });
        }
    });
});
