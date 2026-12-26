import * as assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import * as fc from 'fast-check';
import {
    expectedActiveProxy,
    expectedApplyState,
    expectedSyncWinner,
    expectedTargetOutcome,
    reduceLifecycle
} from './oracle/DomainOracle';
import { ApplyInput, CanonicalMode, LifecycleEvent, ModeInput, SyncInput, TargetInput } from './oracle/DomainModel';
import {
    activeProxyFromSut,
    applyStateFromSut,
    syncWinnerFromSut,
    targetOutcomeFromSut
} from './oracle/SUTAdapters';
import { recordFromFastCheck, writePbtRecord } from './support/PbtLedger';
import { assertRecordedProperty, runAutoOffCalibration } from './support/PbtRunner';

interface ReplayFixture {
    generatorVersions: Record<string, string>;
    fixedSeeds: Record<string, number[]>;
}

function fixtures(): ReplayFixture {
    const fixturePath = path.join(
        process.cwd(),
        '.kiro',
        'specs',
        'domain-verification-assurance',
        'evidence',
        'pbt',
        'replay-fixtures.json'
    );
    return JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as ReplayFixture;
}

function configuredRuns(): number {
    const explicit = Number(process.env.OTAK_PROXY_PROPERTY_RUNS);
    if (Number.isInteger(explicit) && explicit > 0) {
        return explicit;
    }
    return process.env.OTAK_PROXY_TEST_FAST === '1' ? 12 : 50;
}

const requirements = ['DVA-3.1', 'DVA-3.2', 'DVA-3.3', 'DVA-3.4', 'DVA-3.5', 'DVA-3.6', 'DVA-3.7'];

function safeUrlArbitrary(): fc.Arbitrary<string | undefined> {
    return fc.option(
        fc.integer({ min: 0, max: 9_999 }).map(index => `safe://proxy/${index}`),
        { nil: undefined }
    );
}

const modeInputArbitrary: fc.Arbitrary<ModeInput> = fc.record({
    mode: fc.constantFrom<CanonicalMode>('off', 'auto', 'legacy-manual'),
    autoModeOff: fc.boolean(),
    autoProxyUrl: safeUrlArbitrary(),
    manualProxyUrl: safeUrlArbitrary()
});

const applyInputArbitrary: fc.Arbitrary<ApplyInput> = fc.integer({ min: 0, max: 4 }).chain(requiredTargets =>
    fc.record({
        attemptedWrite: fc.boolean(),
        requiredTargets: fc.constant(requiredTargets),
        convergedRequiredTargets: fc.integer({ min: 0, max: requiredTargets }),
        issues: fc.array(fc.constantFrom<ApplyInput['issues'][number]>('blocking', 'user-decision', 'advisory'), { maxLength: 3 })
    })
);

const targetInputArbitrary: fc.Arbitrary<TargetInput> = fc.record({
    targetName: fc.constantFrom<TargetInput['targetName']>(
        'Git configuration',
        'npm configuration',
        'pip configuration',
        'VSCode configuration',
        'Terminal environment'
    ),
    enabled: fc.boolean(),
    result: fc.constantFrom<TargetInput['result']>('success', 'not-installed', 'config-error', 'thrown', 'thrown-non-error')
});

const syncInputArbitrary: fc.Arbitrary<SyncInput> = fc.record({
    localTimestamp: fc.integer({ min: 0, max: 1_000 }),
    remoteTimestamp: fc.integer({ min: 0, max: 1_000 }),
    localInstanceId: fc.constantFrom('actor-a', 'actor-b'),
    remoteInstanceId: fc.constantFrom('actor-a', 'actor-b'),
    localVersion: fc.integer({ min: 0, max: 5 }),
    remoteVersion: fc.integer({ min: 0, max: 5 }),
    now: fc.constant(2_000)
});

const lifecycleEventsArbitrary = fc.array(
    fc.constantFrom<LifecycleEvent>('start', 'begin', 'complete', 'stop', 'cancel', 'timeout', 'crash', 'restart', 'recover'),
    { minLength: 1, maxLength: 20 }
);

suite('Assurance: persisted property-based tests', () => {
    const fixture = fixtures();
    const numRuns = configuredRuns();

    async function runSeeds<T>(propertyId: string, property: fc.Property<T>): Promise<void> {
        for (const seed of fixture.fixedSeeds[propertyId]) {
            await assertRecordedProperty(propertyId, property, { seed, numRuns },
                fixture.generatorVersions[propertyId], requirements);
        }
    }

    test('PBT-MODE-001: canonical mode decisions agree with the SUT for every stored seed', async () => {
        const property = fc.property(modeInputArbitrary, input => {
            assert.strictEqual(activeProxyFromSut(input), expectedActiveProxy(input).value);
        });
        await runSeeds('PBT-MODE-001', property);
    });

    test('PBT-APPLY-001: required-target aggregation agrees with the independent table', async () => {
        const property = fc.property(applyInputArbitrary, input => {
            assert.strictEqual(applyStateFromSut(input), expectedApplyState(input).value);
        });
        await runSeeds('PBT-APPLY-001', property);
    });

    test('PBT-TARGET-001: optional-tool skip and failure stay distinguishable', async () => {
        const property = fc.property(targetInputArbitrary, async input => {
            assert.deepStrictEqual(await targetOutcomeFromSut(input), expectedTargetOutcome(input).value);
        });
        await runSeeds('PBT-TARGET-001', property);
    });

    test('PBT-SYNC-001: duplicate and reordered logical writes never choose a stale winner', async () => {
        const property = fc.property(syncInputArbitrary, input => {
            assert.strictEqual(syncWinnerFromSut(input), expectedSyncWinner(input).value);
        });
        await runSeeds('PBT-SYNC-001', property);
    });

    test('PBT-LIFECYCLE-001: a stop or cancel at the end of an event sequence forbids later effects', async () => {
        const property = fc.property(lifecycleEventsArbitrary, events => {
            const terminated = reduceLifecycle([...events, 'stop', 'complete']);
            assert.strictEqual(terminated.sideEffectsAllowed, false);
            assert.strictEqual(terminated.state, 'stopped');
        });
        await runSeeds('PBT-LIFECYCLE-001', property);
    });

    test('PBT-RECOVERY-001: crash/restart/recover returns to a running state without permitting a pre-restart completion', async () => {
        const property = fc.property(lifecycleEventsArbitrary, prefix => {
            const recovered = reduceLifecycle([...prefix, 'crash', 'restart', 'recover']);
            assert.strictEqual(recovered.state, 'running');
            assert.strictEqual(recovered.terminal, 'recovered');
            assert.strictEqual(recovered.sideEffectsAllowed, true);
        });
        await runSeeds('PBT-RECOVERY-001', property);
    });

    test('PBT-CAL-001: known-bad Auto OFF behavior fails, shrinks, and replays', async () => {
        const propertyId = 'PBT-CAL-001';
        const seed = fixture.fixedSeeds[propertyId][0];
        const result = await runAutoOffCalibration({ seed, numRuns });
        assert.ok(result.numShrinks > 0, 'calibration must demonstrate shrink');
        const replay = await runAutoOffCalibration({ seed: result.seed, path: result.counterexamplePath, numRuns: 1 });
        assert.deepStrictEqual(replay.counterexample, result.counterexample);
        await writePbtRecord(recordFromFastCheck(propertyId, result,
            fixture.generatorVersions[propertyId], requirements, 'calibrated'));
    });
});
