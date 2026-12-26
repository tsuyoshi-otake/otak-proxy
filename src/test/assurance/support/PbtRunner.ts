import * as assert from 'node:assert';
import * as fc from 'fast-check';
import { expectedActiveProxy } from '../oracle/DomainOracle';
import { recordFromFastCheck, writePbtRecord } from './PbtLedger';

interface RunOptions {
    seed: number;
    numRuns: number;
    path?: string;
}

// The observer belongs to this run. The default reporter still rejects an
// ordinary failure after the observer saves it, even when it shrank cleanly.
async function measure<T>(
    property: fc.Property<T>,
    options: RunOptions,
    observer: ((details: fc.RunDetails<T>) => Promise<void>) | 'calibration'
): Promise<fc.RunDetails<T>> {
    let result: fc.RunDetails<T> | undefined;
    await fc.assert(property, {
        ...options,
        noDefaultPlugins: observer === 'calibration',
        plugins: [() => ({
            async onAllRunsComplete(details) {
                result = details;
                if (observer !== 'calibration') {
                    await observer(details);
                }
            }
        })]
    });
    assert.ok(result, 'fast-check did not provide a run result');
    return result;
}

export async function assertRecordedProperty<T>(
    propertyId: string,
    property: fc.Property<T>,
    options: RunOptions,
    generatorVersion: string,
    requirements: readonly string[],
    evidenceRoot?: string
): Promise<void> {
    await measure(property, options, async details => {
        await writePbtRecord(recordFromFastCheck(propertyId, details, generatorVersion, requirements), evidenceRoot);
    });
}

class AutoOffCalibrationFailure extends Error {}

/** The fixture run and the standalone replay must use the same generator and failure. */
export async function runAutoOffCalibration(options: RunOptions) {
    const input = fc.integer({ min: 2, max: 100 }).map(size => ({
        mode: 'auto' as const,
        autoModeOff: true,
        autoProxyUrl: `safe://proxy/${'x'.repeat(size)}`
    }));
    const knownBadProperty = fc.property(input, value => {
        // Deliberately wrong implementation: it ignores Auto OFF.
        if (value.autoProxyUrl !== expectedActiveProxy(value).value) {
            throw new AutoOffCalibrationFailure('auto-off-must-not-yield-an-active-url');
        }
    });
    const result = await measure(knownBadProperty, options, 'calibration');
    assert.ok(result.failed && !result.interrupted && result.errorInstance instanceof AutoOffCalibrationFailure,
        'calibration must reproduce the deliberate Auto OFF failure');
    assert.ok(result.counterexample && result.counterexamplePath, 'calibration needs a replayable counterexample');
    return result;
}
