import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { TerminalEnvConfigManager } from '../config/TerminalEnvConfigManager';
import { createFencedApply } from '../core/GenerationFence';
import { captureLogicalGeneration } from '../core/LogicalGeneration';
import { ProxyApplyDetailedResult } from '../core/ProxyApplierTypes';
import { saveProxyConfigResults } from '../core/ProxyConfigStateTracker';
import { ProxyMode, ProxyState, StateCommitResult, stateRevision } from '../core/types';
import { ProxyIssue } from '../core/v3Types';
import { ProxyDiagnosticReport, ProxyRuntimeDiagnostics } from '../diagnostics/ProxyRuntimeDiagnostics';
import { ErrorAggregator } from '../errors/ErrorAggregator';
import { I18nManager } from '../i18n/I18nManager';
import { ApplyLockRequest, ApplyLockService } from '../remediation/ApplyLockService';
import { FlapTracker, FlapTrackerSettings } from '../remediation/FlapTracker';
import { ProxyRemediationService } from '../remediation/ProxyRemediationService';

type Store = Map<string, unknown>;

function createMemento(store: Store): vscode.Memento & { setKeysForSync(keys: readonly string[]): void } {
    return {
        get: (key: string, defaultValue?: unknown) => store.has(key) ? store.get(key) : defaultValue,
        update: async (key: string, value: unknown) => {
            if (value === undefined) {
                store.delete(key);
            } else {
                store.set(key, value);
            }
        },
        keys: () => [...store.keys()],
        setKeysForSync: () => {}
    };
}

function createContext(store: Store): vscode.ExtensionContext {
    return {
        globalState: createMemento(store),
        workspaceState: createMemento(new Map()),
        subscriptions: [],
        extensionPath: '',
        storagePath: undefined,
        globalStoragePath: '',
        logPath: '',
        extensionUri: vscode.Uri.file(''),
        storageUri: undefined,
        globalStorageUri: vscode.Uri.file(''),
        logUri: vscode.Uri.file(''),
        asAbsolutePath: (relativePath: string) => relativePath,
        environmentVariableCollection: new Map() as unknown as vscode.GlobalEnvironmentVariableCollection,
        extensionMode: vscode.ExtensionMode.Test,
        secrets: {
            get: async () => undefined,
            store: async () => {},
            delete: async () => {},
            onDidChange: () => ({ dispose: () => {} })
        } as unknown as vscode.SecretStorage,
        extension: {
            extensionKind: vscode.ExtensionKind.Workspace,
            packageJSON: { version: 'test' }
        } as unknown as vscode.Extension<unknown>,
        languageModelAccessInformation: {} as unknown
    } as unknown as vscode.ExtensionContext;
}

function stubOtakProxyConfiguration(overrides: Record<string, unknown>): () => void {
    const original = vscode.workspace.getConfiguration;
    (vscode.workspace as unknown as { getConfiguration: typeof vscode.workspace.getConfiguration }).getConfiguration =
        ((section?: string) => {
            if (section === 'otakProxy') {
                return {
                    get: (key: string, defaultValue?: unknown) => key in overrides ? overrides[key] : defaultValue,
                    update: async () => {},
                    inspect: () => undefined,
                    has: () => true
                } as unknown as vscode.WorkspaceConfiguration;
            }
            return original(section);
        }) as typeof vscode.workspace.getConfiguration;
    return () => {
        (vscode.workspace as unknown as { getConfiguration: typeof vscode.workspace.getConfiguration }).getConfiguration = original;
    };
}

function detailedResult(
    success: boolean,
    errors: ProxyApplyDetailedResult['errors'] = [],
    enabled = true
): ProxyApplyDetailedResult {
    return {
        success,
        enabled,
        proxyUrl: enabled ? 'http://proxy.example.com:8080' : '',
        results: {
            gitSuccess: success,
            vscodeSuccess: success,
            npmSuccess: success,
            terminalEnvSuccess: success
        },
        errors
    };
}

function diagnosticReport(issues: ProxyIssue[] = []): ProxyDiagnosticReport {
    return {
        generatedAt: new Date(0).toISOString(),
        runtimeState: 'diagnosed',
        recordedRuntimeState: 'diagnosed',
        desired: { mode: ProxyMode.Off, proxyEnabled: false },
        // The report contract ties converged to runtimeState === 'applied'.
        converged: false,
        executionContext: {
            uiKind: 'desktop',
            extensionHostLocation: 'localUi',
            workspaceHostKind: 'localWindows',
            canUseChildProcess: true,
            canReadWindowsRegistry: true,
            canWriteVSCodeUserSettings: true,
            canAccessWorkspaceFiles: false
        },
        issueCount: issues.length,
        highestPriorityCategory: issues[0]?.category,
        issues,
        observations: {}
    };
}

function managedConvergenceIssue(id: string, targetId: string): ProxyIssue {
    return {
        id,
        fingerprint: `${id}:${targetId}`,
        category: 'applyFailed',
        impact: 'blocksConvergence',
        targetId,
        targetHost: 'workspaceHost',
        expectedSanitized: 'unset',
        actualSanitized: 'http://stale.example.com:8080',
        source: 'diagnostics',
        capability: 'readOnly',
        autoAction: 'none',
        userAction: 'showDetails',
        evidence: {}
    };
}

function terminalAdvisoryIssue(): ProxyIssue {
    return {
        id: 'terminal.existingTerminals',
        fingerprint: 'terminal.existingTerminals:test',
        category: 'needsNewTerminal',
        impact: 'advisoryResidualRisk',
        targetId: 'terminal.existing',
        targetHost: 'workspaceHost',
        source: 'vscode.window.terminals',
        capability: 'readOnly',
        autoAction: 'none',
        userAction: 'openNewTerminal',
        evidence: { terminalCount: 1 }
    };
}

function reloadRequiredIssue(): ProxyIssue {
    return {
        id: 'vscode.reloadRequired',
        fingerprint: 'vscode.reloadRequired:test',
        category: 'needsReload',
        impact: 'requiresUserDecision',
        targetId: 'vscode.window',
        targetHost: 'workspaceHost',
        source: 'diagnostics',
        capability: 'supported',
        autoAction: 'none',
        userAction: 'reloadWindow',
        evidence: {}
    };
}

suite('v3 remediation foundation', () => {
    const flapSettings: FlapTrackerSettings = {
        windowMs: 1000,
        maxAttempts: 2,
        cooldownMs: 5000,
        notificationCooldownMs: 1000
    };

    test('ApplyLockService blocks concurrent writers and takes over stale locks', async () => {
        const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'otak-proxy-lock-test-'));
        let now = 1000;
        const service = new ApplyLockService({ baseDir, now: () => now });
        const target: ApplyLockRequest = {
            targetId: 'git.global.http.proxy',
            targetHost: 'workspaceHost',
            scope: 'hostUser'
        };

        try {
            const first = await service.tryAcquire(target, 100);
            assert.ok(first.acquired && first.handle);

            const second = await service.tryAcquire(target, 100);
            assert.strictEqual(second.acquired, false);
            assert.strictEqual(second.reason, 'held');

            now = 1200;
            const staleTakeover = await service.tryAcquire(target, 100);
            assert.ok(staleTakeover.acquired && staleTakeover.handle);

            await service.release(staleTakeover.handle);
        } finally {
            await fs.rm(baseDir, { recursive: true, force: true });
        }
    });

    test('FlapTracker escalates repeated non-convergence and suppresses further attempts during cooldown', async () => {
        const store = new Map<string, unknown>();
        let now = 1000;
        const tracker = new FlapTracker(createMemento(store), () => now);
        const fingerprint = 'same-issue';

        assert.strictEqual((await tracker.recordAttempt(fingerprint, flapSettings)).allowed, true);
        assert.strictEqual((await tracker.recordNonConvergence(fingerprint, 'externalOverride', flapSettings)).escalated, false);

        now = 1100;
        assert.strictEqual((await tracker.recordAttempt(fingerprint, flapSettings)).allowed, true);
        const convergence = await tracker.recordNonConvergence(fingerprint, 'externalOverride', flapSettings);
        assert.strictEqual(convergence.escalated, true);
        assert.ok(convergence.cooldownUntil && convergence.cooldownUntil > now);

        now = 1200;
        const suppressed = await tracker.recordAttempt(fingerprint, flapSettings);
        assert.strictEqual(suppressed.allowed, false);
        assert.strictEqual(suppressed.cooldownUntil, convergence.cooldownUntil);
    });

    test('ProxyRemediationService retries one eligible manual failure and records diagnostics', async () => {
        const restoreConfig = stubOtakProxyConfiguration({
            notificationLevel: 'off',
            credentialTargetPolicy: 'allowPlaintextTargets',
            remediationDelayedRetryMs: 250
        });
        const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'otak-proxy-remediation-test-'));
        const context = createContext(new Map());
        const calls: string[] = [];
        const diagnostics = {
            run: async () => diagnosticReport()
        } as unknown as ProxyRuntimeDiagnostics;
        const service = new ProxyRemediationService(
            context,
            async () => ({ mode: ProxyMode.Manual, manualProxyUrl: 'http://alice:s3cr3t@proxy.example.com:8080' }),
            {
                lockService: new ApplyLockService({ baseDir }),
                diagnostics,
                sleep: async () => {}
            }
        );

        try {
            const result = await service.applyWithSafety(
                'http://alice:s3cr3t@proxy.example.com:8080',
                true,
                { trigger: 'manual' },
                async (url) => {
                    calls.push(url);
                    return calls.length === 1
                        ? detailedResult(false, [{ target: 'npm configuration', message: 'timeout', errorType: 'TIMEOUT' }])
                        : detailedResult(true);
                }
            );

            assert.strictEqual(result.success, true);
            assert.strictEqual(result.retryAttempted, true);
            assert.strictEqual(result.retrySuppressed, false);
            assert.strictEqual(result.diagnosticReport?.issueCount, 0);
            assert.strictEqual(result.outcome.stopReason, 'converged');
            assert.strictEqual(result.outcome.retryAttempted, true);
            assert.ok(!JSON.stringify(result.outcome).includes('s3cr3t'), 'the outcome must not carry credentials');
            assert.deepStrictEqual(calls, [
                'http://alice:s3cr3t@proxy.example.com:8080',
                'http://alice:s3cr3t@proxy.example.com:8080'
            ]);
        } finally {
            restoreConfig();
            await fs.rm(baseDir, { recursive: true, force: true });
        }
    });

    test('a timeout and a subsequent mismatch share one retry budget (#193)', async () => {
        const restoreConfig = stubOtakProxyConfiguration({ notificationLevel: 'off', hostUserLockEnabled: false });
        let attempts = 0;
        let sleeps = 0;
        const reports: boolean[] = [];
        const issue = managedConvergenceIssue('git.managedProxyMismatch', 'git.global.proxy');
        const service = new ProxyRemediationService(createContext(new Map()), async () => ({ mode: ProxyMode.Auto }), {
            diagnostics: {
                run: async (options?: { bypassSlowCache?: boolean }) => {
                    reports.push(options?.bypassSlowCache === true);
                    return diagnosticReport([issue]);
                }
            } as ProxyRuntimeDiagnostics,
            sleep: async () => { sleeps++; }
        });
        try {
            const result = await service.applyWithSafety('http://proxy.example:8080', true,
                { trigger: 'manual' }, async () => ++attempts === 1
                    ? detailedResult(false, [{ target: 'Git configuration', message: 'timeout', errorType: 'TIMEOUT' }])
                    : detailedResult(true));
            assert.strictEqual(attempts, 2);
            assert.strictEqual(sleeps, 1);
            assert.deepStrictEqual(reports, [true]);
            assert.strictEqual(result.success, false);
            assert.strictEqual(result.outcome.stopReason, 'retryExhausted');
            assert.deepStrictEqual(result.outcome.remainingBlockerIds, [issue.id]);
        } finally {
            restoreConfig();
        }
    });

    test('ProxyRemediationService does not retry permanent configuration failures', async () => {
        const restoreConfig = stubOtakProxyConfiguration({
            notificationLevel: 'off',
            credentialTargetPolicy: 'allowPlaintextTargets',
            automaticRemediationEnabled: true,
            automaticRetryEnabled: true,
            remediationDelayedRetryMs: 0
        });
        const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'otak-proxy-no-retry-config-test-'));
        const context = createContext(new Map());
        let calls = 0;
        const service = new ProxyRemediationService(
            context,
            async () => ({ mode: ProxyMode.Manual }),
            {
                lockService: new ApplyLockService({ baseDir }),
                diagnostics: { run: async () => diagnosticReport() } as unknown as ProxyRuntimeDiagnostics,
                sleep: async () => {}
            }
        );

        try {
            const result = await service.applyWithSafety(
                'http://proxy.example.com:8080',
                true,
                { trigger: 'manual' },
                async () => {
                    calls += 1;
                    return detailedResult(false, [{
                        target: 'npm configuration',
                        message: 'configuration is invalid',
                        errorType: 'CONFIG_ERROR'
                    }]);
                }
            );

            assert.strictEqual(result.success, false);
            assert.strictEqual(result.retryAttempted, false);
            assert.strictEqual(calls, 1);
            assert.strictEqual(result.outcome.stopReason, 'notRetryable');
            assert.deepStrictEqual(result.outcome.errorTypes, ['CONFIG_ERROR']);
            assert.ok(!JSON.stringify(result.outcome).includes('configuration is invalid'), 'error messages stay out of the outcome');
        } finally {
            restoreConfig();
            await fs.rm(baseDir, { recursive: true, force: true });
        }
    });

    test('ProxyRemediationService releases apply locks without waiting for notification dismissal', async () => {
        const restoreConfig = stubOtakProxyConfiguration({
            notificationLevel: 'warnings',
            credentialTargetPolicy: 'allowPlaintextTargets'
        });
        const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'otak-proxy-notify-lock-test-'));
        const context = createContext(new Map());
        const diagnostics = {
            run: async () => diagnosticReport([reloadRequiredIssue()])
        } as unknown as ProxyRuntimeDiagnostics;
        const service = new ProxyRemediationService(
            context,
            async () => ({ mode: ProxyMode.Auto }),
            {
                lockService: new ApplyLockService({ baseDir }),
                diagnostics,
                sleep: async () => {}
            }
        );
        const originalShowWarningMessage = vscode.window.showWarningMessage;
        let dismissNotification!: () => void;
        const pendingNotification = new Promise<undefined>(resolve => {
            dismissNotification = () => resolve(undefined);
        });
        (vscode.window as unknown as {
            showWarningMessage: (...args: unknown[]) => Thenable<string | undefined>;
        }).showWarningMessage = (() => pendingNotification) as (...args: unknown[]) => Thenable<string | undefined>;
        let applyPromise: Promise<unknown> | undefined;

        try {
            applyPromise = service.applyWithSafety(
                'http://proxy.example.com:8080',
                true,
                { trigger: 'autoDetection' },
                async () => detailedResult(true)
            );

            const outcome = await Promise.race([
                applyPromise.then(() => 'resolved'),
                new Promise<string>(resolve => setTimeout(() => resolve('timeout'), 100))
            ]);
            assert.strictEqual(outcome, 'resolved', 'apply must not wait for the warning notification to be dismissed');

            const lockProbe = await new ApplyLockService({ baseDir }).tryAcquire({
                targetId: 'vscode.http.proxy',
                targetHost: 'workspaceHost',
                scope: 'profile'
            }, 1000);
            assert.strictEqual(lockProbe.acquired, true, 'apply lock must be released after apply result resolves');
            if (lockProbe.acquired && lockProbe.handle) {
                await new ApplyLockService({ baseDir }).release(lockProbe.handle);
            }
        } finally {
            dismissNotification();
            await applyPromise?.catch(() => undefined);
            (vscode.window as unknown as {
                showWarningMessage: typeof vscode.window.showWarningMessage;
            }).showWarningMessage = originalShowWarningMessage;
            restoreConfig();
            await fs.rm(baseDir, { recursive: true, force: true });
        }
    });

    test('ProxyRemediationService does not show warning notifications for existing terminal advisories', async () => {
        const restoreConfig = stubOtakProxyConfiguration({
            notificationLevel: 'warnings',
            credentialTargetPolicy: 'allowPlaintextTargets'
        });
        const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'otak-proxy-terminal-advisory-test-'));
        const context = createContext(new Map());
        const diagnostics = {
            run: async () => diagnosticReport([terminalAdvisoryIssue()])
        } as unknown as ProxyRuntimeDiagnostics;
        const service = new ProxyRemediationService(
            context,
            async () => ({ mode: ProxyMode.Auto }),
            {
                lockService: new ApplyLockService({ baseDir }),
                diagnostics,
                sleep: async () => {}
            }
        );
        const originalShowWarningMessage = vscode.window.showWarningMessage;
        let warningCount = 0;
        (vscode.window as unknown as {
            showWarningMessage: (...args: unknown[]) => Thenable<string | undefined>;
        }).showWarningMessage = (() => {
            warningCount++;
            return Promise.resolve(undefined);
        }) as (...args: unknown[]) => Thenable<string | undefined>;

        try {
            const result = await service.applyWithSafety(
                'http://proxy.example.com:8080',
                true,
                { trigger: 'autoDetection' },
                async () => detailedResult(true)
            );
            await new Promise(resolve => setTimeout(resolve, 20));

            assert.strictEqual(result.success, true);
            assert.strictEqual(result.diagnosticReport?.issueCount, 1);
            assert.strictEqual(warningCount, 0, 'existing terminal advisory should remain diagnostics-only');
        } finally {
            (vscode.window as unknown as {
                showWarningMessage: typeof vscode.window.showWarningMessage;
            }).showWarningMessage = originalShowWarningMessage;
            restoreConfig();
            await fs.rm(baseDir, { recursive: true, force: true });
        }
    });

    test('ProxyRemediationService keeps managed proxy mismatches diagnostics-only at warnings level', async () => {
        const restoreConfig = stubOtakProxyConfiguration({
            notificationLevel: 'warnings',
            credentialTargetPolicy: 'allowPlaintextTargets',
            automaticRemediationEnabled: false
        });
        const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'otak-proxy-managed-mismatch-notify-test-'));
        const context = createContext(new Map());
        const diagnostics = {
            run: async () => diagnosticReport([
                managedConvergenceIssue('npm.managedProxyMismatch', 'npm.user.proxy')
            ])
        } as unknown as ProxyRuntimeDiagnostics;
        const service = new ProxyRemediationService(
            context,
            async () => ({ mode: ProxyMode.Auto }),
            {
                lockService: new ApplyLockService({ baseDir }),
                diagnostics,
                sleep: async () => {}
            }
        );
        const originalShowWarningMessage = vscode.window.showWarningMessage;
        let warningCount = 0;
        (vscode.window as unknown as {
            showWarningMessage: (...args: unknown[]) => Thenable<string | undefined>;
        }).showWarningMessage = (() => {
            warningCount++;
            return Promise.resolve(undefined);
        }) as (...args: unknown[]) => Thenable<string | undefined>;

        try {
            const result = await service.applyWithSafety(
                'http://proxy.example.com:8080',
                true,
                { trigger: 'autoDetection' },
                async () => detailedResult(true)
            );
            await new Promise(resolve => setTimeout(resolve, 20));

            assert.strictEqual(result.success, false);
            assert.strictEqual(result.diagnosticReport?.issueCount, 1);
            assert.strictEqual(warningCount, 0, 'managed proxy mismatches should not interrupt users by default');
        } finally {
            (vscode.window as unknown as {
                showWarningMessage: typeof vscode.window.showWarningMessage;
            }).showWarningMessage = originalShowWarningMessage;
            restoreConfig();
            await fs.rm(baseDir, { recursive: true, force: true });
        }
    });

    test('ProxyRemediationService still warns for issues that require user action', async () => {
        const restoreConfig = stubOtakProxyConfiguration({
            notificationLevel: 'warnings',
            credentialTargetPolicy: 'allowPlaintextTargets'
        });
        const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'otak-proxy-user-action-notify-test-'));
        const context = createContext(new Map());
        const diagnostics = {
            run: async () => diagnosticReport([reloadRequiredIssue()])
        } as unknown as ProxyRuntimeDiagnostics;
        const service = new ProxyRemediationService(
            context,
            async () => ({ mode: ProxyMode.Auto }),
            {
                lockService: new ApplyLockService({ baseDir }),
                diagnostics,
                sleep: async () => {}
            }
        );
        const originalShowWarningMessage = vscode.window.showWarningMessage;
        let warningCount = 0;
        (vscode.window as unknown as {
            showWarningMessage: (...args: unknown[]) => Thenable<string | undefined>;
        }).showWarningMessage = (() => {
            warningCount++;
            return Promise.resolve(undefined);
        }) as (...args: unknown[]) => Thenable<string | undefined>;

        try {
            const result = await service.applyWithSafety(
                'http://proxy.example.com:8080',
                true,
                { trigger: 'autoDetection' },
                async () => detailedResult(true)
            );
            await new Promise(resolve => setTimeout(resolve, 20));

            assert.strictEqual(result.success, true);
            assert.strictEqual(result.diagnosticReport?.issueCount, 1);
            assert.strictEqual(warningCount, 1, 'user-action issues should still notify');
        } finally {
            (vscode.window as unknown as {
                showWarningMessage: typeof vscode.window.showWarningMessage;
            }).showWarningMessage = originalShowWarningMessage;
            restoreConfig();
            await fs.rm(baseDir, { recursive: true, force: true });
        }
    });

    test('flap detection trips despite the failing target changing every attempt (#15)', async () => {
        const restoreConfig = stubOtakProxyConfiguration({
            notificationLevel: 'off',
            credentialTargetPolicy: 'allowPlaintextTargets',
            remediationDelayedRetryMs: 0,
            remediationFlapMaxAttempts: 2,
            automaticRemediationEnabled: true,
            automaticRetryEnabled: true
        });
        const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'otak-proxy-flap-apply-'));
        const context = createContext(new Map());
        const now = 1000;
        const diagnostics = { run: async () => diagnosticReport() } as unknown as ProxyRuntimeDiagnostics;
        const service = new ProxyRemediationService(
            context,
            async () => ({ mode: ProxyMode.Auto }),
            {
                lockService: new ApplyLockService({ baseDir }),
                diagnostics,
                sleep: async () => {},
                flapTracker: new FlapTracker(context.globalState, () => now)
            }
        );

        try {
            const results = [];
            for (let i = 0; i < 3; i++) {
                // Each attempt fails on a DIFFERENT target (an external tool stomping
                // a different write each cycle). The old fingerprint keyed on the
                // failing-target set, so every attempt landed in a fresh bucket.
                const target = `volatile-target-${i}`;
                results.push(await service.applyWithSafety(
                    'http://proxy.example.com:8080',
                    true,
                    { trigger: 'autoDetection' },
                    async () => detailedResult(false, [{ target, message: 'stomped', errorType: 'LOCKED' }])
                ));
            }

            assert.strictEqual(results[0].retrySuppressed, false, 'the first attempt must be allowed');
            assert.strictEqual(
                results[2].retrySuppressed,
                true,
                'flap must trip after maxAttempts even though the failing target changes each attempt'
            );
            assert.strictEqual(results[2].outcome.stopReason, 'flapSuppressed');
        } finally {
            restoreConfig();
            await fs.rm(baseDir, { recursive: true, force: true });
        }
    });

    test('OFF-apply flap trips despite the prior proxy URL changing every attempt (#15)', async () => {
        const restoreConfig = stubOtakProxyConfiguration({
            notificationLevel: 'off',
            credentialTargetPolicy: 'allowPlaintextTargets',
            remediationDelayedRetryMs: 0,
            remediationFlapMaxAttempts: 2,
            automaticRemediationEnabled: true,
            automaticRetryEnabled: true
        });
        const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'otak-proxy-flap-off-'));
        const context = createContext(new Map());
        const now = 1000;
        const diagnostics = { run: async () => diagnosticReport() } as unknown as ProxyRuntimeDiagnostics;
        const service = new ProxyRemediationService(
            context,
            async () => ({ mode: ProxyMode.Off }),
            {
                lockService: new ApplyLockService({ baseDir }),
                diagnostics,
                sleep: async () => {},
                flapTracker: new FlapTracker(context.globalState, () => now)
            }
        );

        try {
            const results = [];
            for (let i = 0; i < 3; i++) {
                // A disable apply is URL-independent, but reachability-OFF callers pass
                // the prior proxy URL, which varies. It must not split the flap bucket.
                results.push(await service.applyWithSafety(
                    `http://prior-${i}.example.com:8080`,
                    false,
                    { trigger: 'autoDetection' },
                    async (_url, enabled) => detailedResult(false, [{ target: 'git config', message: 'stomped', errorType: 'LOCKED' }], enabled)
                ));
            }

            assert.strictEqual(results[0].retrySuppressed, false, 'the first OFF attempt must be allowed');
            assert.strictEqual(
                results[2].retrySuppressed,
                true,
                'OFF flap must trip after maxAttempts even though the prior URL changes each attempt'
            );
        } finally {
            restoreConfig();
            await fs.rm(baseDir, { recursive: true, force: true });
        }
    });

    test('convergence flap trips despite the observed stale value changing every attempt (#15)', async () => {
        const restoreConfig = stubOtakProxyConfiguration({
            notificationLevel: 'off',
            credentialTargetPolicy: 'allowPlaintextTargets',
            remediationDelayedRetryMs: 0,
            remediationFlapMaxAttempts: 2,
            automaticRemediationEnabled: true,
            automaticRetryEnabled: true
        });
        const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'otak-proxy-flap-conv-'));
        const context = createContext(new Map());
        const now = 1000;
        let callIndex = 0;
        const diagnostics = {
            run: async () => {
                // A retryable convergence issue whose OBSERVED residual value differs
                // each cycle (an external tool leaving a different leftover). The old
                // fingerprint keyed on actualSanitized, so it never accumulated.
                const issue = managedConvergenceIssue('npm.managedProxyResidual', 'npm.user.proxy');
                issue.actualSanitized = `http://stale-${callIndex}.example.com:8080`;
                return diagnosticReport([issue]);
            }
        } as unknown as ProxyRuntimeDiagnostics;
        const service = new ProxyRemediationService(
            context,
            async () => ({ mode: ProxyMode.Auto, autoModeOff: true, npmConfigured: false }),
            {
                lockService: new ApplyLockService({ baseDir }),
                diagnostics,
                sleep: async () => {},
                flapTracker: new FlapTracker(context.globalState, () => now)
            }
        );

        try {
            const results = [];
            for (let i = 0; i < 3; i++) {
                callIndex = i;
                results.push(await service.applyWithSafety(
                    '',
                    false,
                    { trigger: 'autoDetection' },
                    async (_url, enabled) => detailedResult(true, [], enabled)
                ));
            }

            assert.strictEqual(results[0].retrySuppressed, false, 'the first convergence retry must be allowed');
            assert.strictEqual(
                results[2].retrySuppressed,
                true,
                'convergence flap must trip after maxAttempts even though the observed stale value changes each attempt'
            );
        } finally {
            restoreConfig();
            await fs.rm(baseDir, { recursive: true, force: true });
        }
    });

    test('ProxyRemediationService retries successful OFF writes when diagnostics still sees managed proxy', async () => {
        const restoreConfig = stubOtakProxyConfiguration({
            notificationLevel: 'off',
            credentialTargetPolicy: 'allowPlaintextTargets',
            remediationDelayedRetryMs: 250
        });
        const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'otak-proxy-off-convergence-test-'));
        const context = createContext(new Map());
        const calls: Array<{ enabled: boolean; silent?: boolean }> = [];
        const diagnosticOptions: unknown[] = [];
        const reports = [
            diagnosticReport([managedConvergenceIssue('npm.managedProxyResidual', 'npm.user.proxy')]),
            diagnosticReport()
        ];
        const diagnostics = {
            run: async (options?: unknown) => {
                diagnosticOptions.push(options);
                return reports.shift() ?? diagnosticReport();
            }
        } as unknown as ProxyRuntimeDiagnostics;
        const service = new ProxyRemediationService(
            context,
            async () => ({ mode: ProxyMode.Auto, autoModeOff: true, npmConfigured: false }),
            {
                lockService: new ApplyLockService({ baseDir }),
                diagnostics,
                sleep: async () => {}
            }
        );

        try {
            const result = await service.applyWithSafety(
                '',
                false,
                { trigger: 'manual' },
                async (_url, enabled, options) => {
                    calls.push({ enabled, silent: options?.silent });
                    return detailedResult(true, [], enabled);
                }
            );

            assert.strictEqual(result.success, true);
            assert.strictEqual(result.retryAttempted, true);
            assert.strictEqual(result.retrySuppressed, false);
            assert.deepStrictEqual(calls, [
                { enabled: false, silent: undefined },
                { enabled: false, silent: true }
            ]);
            assert.strictEqual(result.outcome.stopReason, 'converged');
            assert.strictEqual(result.outcome.retryAttempted, true);
            assert.strictEqual(result.outcome.desiredEnabled, false);
            assert.ok(diagnosticOptions.every(option =>
                typeof option === 'object' &&
                option !== null &&
                (option as { bypassSlowCache?: boolean }).bypassSlowCache === true
            ));
        } finally {
            restoreConfig();
            await fs.rm(baseDir, { recursive: true, force: true });
        }
    });

    test('ProxyRemediationService retries successful ON writes when diagnostics sees a managed proxy mismatch', async () => {
        const restoreConfig = stubOtakProxyConfiguration({
            notificationLevel: 'off',
            credentialTargetPolicy: 'allowPlaintextTargets',
            remediationDelayedRetryMs: 250
        });
        const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'otak-proxy-on-convergence-test-'));
        const context = createContext(new Map());
        const calls: Array<{ url: string; enabled: boolean; silent?: boolean }> = [];
        const reports = [
            diagnosticReport([managedConvergenceIssue('git.managedProxyMismatch', 'git.global.proxy')]),
            diagnosticReport()
        ];
        const diagnostics = {
            run: async () => reports.shift() ?? diagnosticReport()
        } as unknown as ProxyRuntimeDiagnostics;
        const service = new ProxyRemediationService(
            context,
            async () => ({
                mode: ProxyMode.Auto,
                autoProxyUrl: 'http://proxy.example.com:8080',
                gitConfigured: true
            }),
            {
                lockService: new ApplyLockService({ baseDir }),
                diagnostics,
                sleep: async () => {}
            }
        );

        try {
            const result = await service.applyWithSafety(
                'http://proxy.example.com:8080',
                true,
                { trigger: 'manual' },
                async (url, enabled, options) => {
                    calls.push({ url, enabled, silent: options?.silent });
                    return detailedResult(true, [], enabled);
                }
            );

            assert.strictEqual(result.success, true);
            assert.strictEqual(result.retryAttempted, true);
            assert.strictEqual(result.retrySuppressed, false);
            assert.deepStrictEqual(calls, [
                { url: 'http://proxy.example.com:8080', enabled: true, silent: undefined },
                { url: 'http://proxy.example.com:8080', enabled: true, silent: true }
            ]);
        } finally {
            restoreConfig();
            await fs.rm(baseDir, { recursive: true, force: true });
        }
    });

    test('ProxyRemediationService retries sync-applied failures once under the same flap bounds', async () => {
        const restoreConfig = stubOtakProxyConfiguration({ notificationLevel: 'off' });
        const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'otak-proxy-sync-test-'));
        const context = createContext(new Map());
        let calls = 0;
        const service = new ProxyRemediationService(
            context,
            async () => ({ mode: ProxyMode.Manual }),
            {
                lockService: new ApplyLockService({ baseDir }),
                diagnostics: { run: async () => diagnosticReport() } as unknown as ProxyRuntimeDiagnostics,
                sleep: async () => {}
            }
        );

        try {
            const result = await service.applyWithSafety(
                'http://proxy.example.com:8080',
                true,
                { trigger: 'sync', silent: true },
                async () => {
                    calls += 1;
                    return detailedResult(false, [{ target: 'Git configuration', message: 'locked', errorType: 'LOCKED' }]);
                }
            );

            assert.strictEqual(result.success, false);
            assert.strictEqual(result.retryAttempted, true);
            assert.strictEqual(calls, 2);
        } finally {
            restoreConfig();
            await fs.rm(baseDir, { recursive: true, force: true });
        }
    });

    test('ProxyRemediationService blocks credential-bearing target writes when policy forbids plaintext targets', async () => {
        const restoreConfig = stubOtakProxyConfiguration({
            notificationLevel: 'off',
            credentialTargetPolicy: 'blockPlaintextTargets'
        });
        const context = createContext(new Map());
        let calls = 0;
        const service = new ProxyRemediationService(
            context,
            async () => ({ mode: ProxyMode.Manual }),
            {
                diagnostics: { run: async () => diagnosticReport() } as unknown as ProxyRuntimeDiagnostics
            }
        );

        try {
            const result = await service.applyWithSafety(
                'http://alice:s3cr3t@proxy.example.com:8080',
                true,
                { trigger: 'manual' },
                async () => {
                    calls += 1;
                    return detailedResult(true);
                }
            );

            assert.strictEqual(result.success, false);
            assert.strictEqual(calls, 0);
            assert.strictEqual(result.retryAttempted, false);
            assert.strictEqual(result.outcome.stopReason, 'consentRequired');
        } finally {
            restoreConfig();
        }
    });

    test('ProxyRemediationService skips writes when another window holds a host-user lock', async () => {
        const restoreConfig = stubOtakProxyConfiguration({ notificationLevel: 'off' });
        const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'otak-proxy-lock-skip-test-'));
        const context = createContext(new Map());
        const lockService = new ApplyLockService({ baseDir });
        const held = await lockService.tryAcquire({
            targetId: 'git.global.http.proxy',
            targetHost: 'workspaceHost',
            scope: 'hostUser'
        }, 30000);
        assert.ok(held.acquired && held.handle);

        let calls = 0;
        const service = new ProxyRemediationService(
            context,
            async () => ({ mode: ProxyMode.Manual }),
            {
                lockService,
                diagnostics: { run: async () => diagnosticReport() } as unknown as ProxyRuntimeDiagnostics,
                // The bounded lock wait (#30) runs through the injected sleep;
                // the lock stays held the whole time, so the apply must still
                // be skipped — just without real-time delays in the test.
                sleep: async () => {}
            }
        );

        try {
            const result = await service.applyWithSafety(
                'http://proxy.example.com:8080',
                true,
                { trigger: 'manual' },
                async () => {
                    calls += 1;
                    return detailedResult(true);
                }
            );

            assert.strictEqual(result.success, false);
            assert.strictEqual(result.lockSkipped, true);
            assert.strictEqual(calls, 0);
            assert.strictEqual(result.outcome.stopReason, 'lockSkipped');
            assert.strictEqual(service.getLastOutcome()?.stopReason, 'lockSkipped');
        } finally {
            await lockService.release(held.handle);
            restoreConfig();
            await fs.rm(baseDir, { recursive: true, force: true });
        }
    });

    test('ProxyRemediationService proceeds when the lock is released during the bounded wait (#30)', async () => {
        const restoreConfig = stubOtakProxyConfiguration({ notificationLevel: 'off' });
        const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'otak-proxy-lock-wait-test-'));
        const context = createContext(new Map());
        const lockService = new ApplyLockService({ baseDir });
        const held = await lockService.tryAcquire({
            targetId: 'git.global.http.proxy',
            targetHost: 'workspaceHost',
            scope: 'hostUser'
        }, 30000);
        assert.ok(held.acquired && held.handle);

        let calls = 0;
        let released = false;
        const service = new ProxyRemediationService(
            context,
            async () => ({ mode: ProxyMode.Manual }),
            {
                lockService,
                diagnostics: { run: async () => diagnosticReport() } as unknown as ProxyRuntimeDiagnostics,
                // The "other window" finishes its convergence during the first
                // wait slot and releases the lock.
                sleep: async () => {
                    if (!released && held.handle) {
                        released = true;
                        await lockService.release(held.handle);
                    }
                }
            }
        );

        try {
            const result = await service.applyWithSafety(
                'http://proxy.example.com:8080',
                true,
                { trigger: 'manual' },
                async () => {
                    calls += 1;
                    return detailedResult(true);
                }
            );

            assert.strictEqual(result.success, true);
            assert.strictEqual(result.lockSkipped, false);
            assert.strictEqual(calls, 1);
        } finally {
            restoreConfig();
            await fs.rm(baseDir, { recursive: true, force: true });
        }
    });

    test('a lock skip with converged post-wait diagnostics stays silent (#30)', async () => {
        const restoreConfig = stubOtakProxyConfiguration({ notificationLevel: 'warnings' });
        const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'otak-proxy-lock-silent-test-'));
        const context = createContext(new Map());
        const lockService = new ApplyLockService({ baseDir });
        const held = await lockService.tryAcquire({
            targetId: 'git.global.http.proxy',
            targetHost: 'workspaceHost',
            scope: 'hostUser'
        }, 30000);
        assert.ok(held.acquired && held.handle);

        const service = new ProxyRemediationService(
            context,
            async () => ({ mode: ProxyMode.Manual }),
            {
                lockService,
                diagnostics: { run: async () => diagnosticReport() } as unknown as ProxyRuntimeDiagnostics,
                sleep: async () => {}
            }
        );
        const originalShowWarningMessage = vscode.window.showWarningMessage;
        let warningCount = 0;
        (vscode.window as unknown as {
            showWarningMessage: (...args: unknown[]) => Thenable<string | undefined>;
        }).showWarningMessage = (() => {
            warningCount++;
            return Promise.resolve(undefined);
        }) as (...args: unknown[]) => Thenable<string | undefined>;

        try {
            const result = await service.applyWithSafety(
                'http://proxy.example.com:8080',
                true,
                { trigger: 'manual' },
                async () => detailedResult(true)
            );
            await new Promise(resolve => setTimeout(resolve, 20));

            assert.strictEqual(result.lockSkipped, true);
            assert.strictEqual(
                warningCount, 0,
                'losing the lock race with clean diagnostics must not surface a notification'
            );
        } finally {
            (vscode.window as unknown as {
                showWarningMessage: typeof vscode.window.showWarningMessage;
            }).showWarningMessage = originalShowWarningMessage;
            await lockService.release(held.handle);
            restoreConfig();
            await fs.rm(baseDir, { recursive: true, force: true });
        }
    });

    test('a lock skip with a persistent convergence blocker warns once (#30)', async () => {
        const restoreConfig = stubOtakProxyConfiguration({ notificationLevel: 'warnings' });
        const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'otak-proxy-lock-diverged-test-'));
        const context = createContext(new Map());
        const lockService = new ApplyLockService({ baseDir });
        const held = await lockService.tryAcquire({
            targetId: 'git.global.http.proxy',
            targetHost: 'workspaceHost',
            scope: 'hostUser'
        }, 30000);
        assert.ok(held.acquired && held.handle);

        const service = new ProxyRemediationService(
            context,
            async () => ({ mode: ProxyMode.Manual }),
            {
                lockService,
                diagnostics: {
                    run: async () => diagnosticReport([
                        managedConvergenceIssue('git.managedProxyMismatch', 'git.global.http.proxy')
                    ])
                } as unknown as ProxyRuntimeDiagnostics,
                sleep: async () => {}
            }
        );
        const originalShowWarningMessage = vscode.window.showWarningMessage;
        let warningCount = 0;
        (vscode.window as unknown as {
            showWarningMessage: (...args: unknown[]) => Thenable<string | undefined>;
        }).showWarningMessage = (() => {
            warningCount++;
            return Promise.resolve(undefined);
        }) as (...args: unknown[]) => Thenable<string | undefined>;

        try {
            const result = await service.applyWithSafety(
                'http://proxy.example.com:8080',
                true,
                { trigger: 'manual' },
                async () => detailedResult(true)
            );
            await new Promise(resolve => setTimeout(resolve, 20));

            assert.strictEqual(result.lockSkipped, true);
            assert.strictEqual(
                warningCount, 1,
                'a convergence blocker that survives the bounded wait is real divergence and must warn'
            );
        } finally {
            (vscode.window as unknown as {
                showWarningMessage: typeof vscode.window.showWarningMessage;
            }).showWarningMessage = originalShowWarningMessage;
            await lockService.release(held.handle);
            restoreConfig();
            await fs.rm(baseDir, { recursive: true, force: true });
        }
    });

    /**
     * #108 item 4: a lock directory the extension cannot use is an `ioError`
     * lock outcome, not a throw and not a skip — nothing is written, the stop
     * reason records it, and a non-silent apply shows the normal failure
     * notification.
     */
    function ioErrorLockService(): ApplyLockService {
        return {
            withLocks: async () => ({
                acquired: false as const,
                failed: {
                    acquired: false as const,
                    reason: 'ioError' as const,
                    ioError: { dir: '/tmp/otak-proxy-2000', why: 'wrongOwner' as const }
                }
            })
        } as unknown as ApplyLockService;
    }

    test('a lock directory ioError writes nothing and records lockIoError (#108)', async () => {
        const restoreConfig = stubOtakProxyConfiguration({ notificationLevel: 'off' });
        const context = createContext(new Map());
        let calls = 0;
        const service = new ProxyRemediationService(
            context,
            async () => ({ mode: ProxyMode.Manual }),
            {
                lockService: ioErrorLockService(),
                diagnostics: { run: async () => diagnosticReport() } as unknown as ProxyRuntimeDiagnostics,
                sleep: async () => {}
            }
        );

        try {
            const result = await service.applyWithSafety(
                'http://proxy.example.com:8080',
                true,
                { trigger: 'manual' },
                async () => {
                    calls += 1;
                    return detailedResult(true);
                }
            );

            assert.strictEqual(result.success, false);
            assert.strictEqual(result.lockSkipped, false);
            assert.strictEqual(result.lockIoError, true);
            assert.strictEqual(calls, 0, 'no target may be written without the lock');
            assert.strictEqual(result.outcome.stopReason, 'lockIoError');
            assert.strictEqual(result.diagnosticReport?.issueCount, 0, 'sanitized diagnostics are still recorded');
            assert.strictEqual(service.getLastOutcome()?.stopReason, 'lockIoError');
        } finally {
            restoreConfig();
        }
    });

    test('a lock directory ioError shows the applyFailed notification once (#108)', async () => {
        const restoreConfig = stubOtakProxyConfiguration({ notificationLevel: 'warnings' });
        const context = createContext(new Map());
        const service = new ProxyRemediationService(
            context,
            async () => ({ mode: ProxyMode.Manual }),
            {
                lockService: ioErrorLockService(),
                diagnostics: { run: async () => diagnosticReport() } as unknown as ProxyRuntimeDiagnostics,
                sleep: async () => {}
            }
        );
        const originalShowWarningMessage = vscode.window.showWarningMessage;
        const warnings: Array<{ message: unknown; items: unknown[] }> = [];
        (vscode.window as unknown as {
            showWarningMessage: (...args: unknown[]) => Thenable<string | undefined>;
        }).showWarningMessage = ((message: unknown, ...items: unknown[]) => {
            warnings.push({ message, items });
            return Promise.resolve(undefined);
        }) as (...args: unknown[]) => Thenable<string | undefined>;

        try {
            await service.applyWithSafety(
                'http://proxy.example.com:8080',
                true,
                { trigger: 'manual' },
                async () => detailedResult(true)
            );
            await new Promise(resolve => setTimeout(resolve, 20));

            const i18n = I18nManager.getInstance();
            assert.strictEqual(warnings.length, 1, 'an unusable lock directory is a real apply failure');
            assert.strictEqual(warnings[0].message, i18n.t('remediation.notification.applyFailed'));
            assert.deepStrictEqual(warnings[0].items, [i18n.t('action.showDetails')]);
        } finally {
            (vscode.window as unknown as {
                showWarningMessage: typeof vscode.window.showWarningMessage;
            }).showWarningMessage = originalShowWarningMessage;
            restoreConfig();
        }
    });

    test('a silent apply with a lock directory ioError shows no notification (#108)', async () => {
        const restoreConfig = stubOtakProxyConfiguration({ notificationLevel: 'warnings' });
        const context = createContext(new Map());
        const service = new ProxyRemediationService(
            context,
            async () => ({ mode: ProxyMode.Manual }),
            {
                lockService: ioErrorLockService(),
                diagnostics: { run: async () => diagnosticReport() } as unknown as ProxyRuntimeDiagnostics,
                sleep: async () => {}
            }
        );
        const originalShowWarningMessage = vscode.window.showWarningMessage;
        let warningCount = 0;
        (vscode.window as unknown as {
            showWarningMessage: (...args: unknown[]) => Thenable<string | undefined>;
        }).showWarningMessage = (() => {
            warningCount++;
            return Promise.resolve(undefined);
        }) as (...args: unknown[]) => Thenable<string | undefined>;

        try {
            const result = await service.applyWithSafety(
                'http://proxy.example.com:8080',
                true,
                { trigger: 'startup', silent: true },
                async () => detailedResult(true)
            );
            await new Promise(resolve => setTimeout(resolve, 20));

            assert.strictEqual(result.lockIoError, true);
            assert.strictEqual(warningCount, 0, 'silent applies stay silent');
        } finally {
            (vscode.window as unknown as {
                showWarningMessage: typeof vscode.window.showWarningMessage;
            }).showWarningMessage = originalShowWarningMessage;
            restoreConfig();
        }
    });

    test('TerminalEnvConfigManager supports Windows-style uppercase env and Off masking', async () => {
        const replaced: Record<string, string> = {};
        const deleted: string[] = [];
        const manager = new TerminalEnvConfigManager({
            replace: (key: string, value: string) => {
                replaced[key] = value;
            },
            delete: (key: string) => {
                deleted.push(key);
            }
        }, {
            includeLowercase: false,
            noProxy: 'localhost,127.0.0.1',
            maskOnUnset: true
        });

        await manager.setProxy('http://proxy.example.com:8080');
        assert.strictEqual(replaced.HTTP_PROXY, 'http://proxy.example.com:8080');
        assert.strictEqual(replaced.HTTPS_PROXY, 'http://proxy.example.com:8080');
        assert.strictEqual(replaced.NO_PROXY, 'localhost,127.0.0.1');
        assert.strictEqual(replaced.http_proxy, undefined);

        await manager.unsetProxy();
        assert.strictEqual(replaced.HTTP_PROXY, '');
        assert.strictEqual(replaced.HTTPS_PROXY, '');
        assert.strictEqual(replaced.ALL_PROXY, undefined);
        assert.strictEqual(replaced.NO_PROXY, '');
        assert.deepStrictEqual(deleted, []);
    });
});

/**
 * #78: every apply request ends with exactly one traceable stop reason, and a
 * remediation retry composed with the real generation fence reaches the applier.
 */
suite('Remediation terminal outcome (#78)', () => {
    interface FenceHarness {
        state: ProxyState;
        realApplies: number;
        manager: {
            getState: () => Promise<ProxyState>;
            saveState: (next: ProxyState) => Promise<void>;
            commitState: (expected: number, next: ProxyState) => Promise<StateCommitResult>;
        };
    }

    function createFenceHarness(initial: ProxyState): FenceHarness {
        const harness = { state: { revision: 1, ...initial }, realApplies: 0 } as FenceHarness;
        harness.manager = {
            getState: async () => ({ ...harness.state }),
            saveState: async (next: ProxyState) => {
                harness.state = { ...next, revision: stateRevision(harness.state) + 1 };
            },
            commitState: async (expected: number, next: ProxyState): Promise<StateCommitResult> => {
                if (stateRevision(harness.state) !== expected) {
                    return { kind: 'superseded', current: { ...harness.state } };
                }
                harness.state = { ...next, revision: expected + 1 };
                return { kind: 'committed', revision: expected + 1, state: { ...harness.state } };
            }
        };
        return harness;
    }

    /** Composed like extension.ts: ProxyApplier commits its own results, wrapped in the real fence. */
    function fencedOffApply(harness: FenceHarness) {
        return createFencedApply(
            harness.manager,
            captureLogicalGeneration(harness.state),
            'manual',
            async (proxyUrl, enabled) => {
                const generation = captureLogicalGeneration(harness.state);
                harness.realApplies += 1;
                const results = {
                    gitSuccess: true,
                    vscodeSuccess: true,
                    npmSuccess: true,
                    terminalEnvSuccess: true,
                    gitOutcome: 'cleared' as const,
                    vscodeOutcome: 'cleared' as const,
                    npmOutcome: 'cleared' as const,
                    terminalEnvOutcome: 'cleared' as const
                };
                const committedRevision = await saveProxyConfigResults(
                    harness.manager as never, enabled, results, new ErrorAggregator(), generation
                );
                return { success: true, enabled, proxyUrl, results, errors: [], committedRevision };
            }
        );
    }

    async function withService<T>(
        settings: Record<string, unknown>,
        reports: ProxyDiagnosticReport[],
        run: (service: ProxyRemediationService) => Promise<T>
    ): Promise<T> {
        const restoreConfig = stubOtakProxyConfiguration({
            notificationLevel: 'off',
            credentialTargetPolicy: 'allowPlaintextTargets',
            remediationDelayedRetryMs: 0,
            hostUserLockEnabled: false,
            ...settings
        });
        const service = new ProxyRemediationService(
            createContext(new Map()),
            async () => ({ mode: ProxyMode.Off }),
            {
                diagnostics: { run: async () => reports.shift() ?? diagnosticReport() } as unknown as ProxyRuntimeDiagnostics,
                sleep: async () => {}
            }
        );
        try {
            return await run(service);
        } finally {
            restoreConfig();
        }
    }

    const residual = () => managedConvergenceIssue('git.managedProxyResidual', 'git.global.proxy');

    test('a residual retry through the real generation fence reaches the applier', async () => {
        const harness = createFenceHarness({ mode: ProxyMode.Off });
        const result = await withService({}, [diagnosticReport([residual()]), diagnosticReport()], service =>
            service.applyWithSafety('', false, { trigger: 'manual' }, fencedOffApply(harness))
        );

        assert.strictEqual(harness.realApplies, 2, 'our own result commit must not discard the retry as stale');
        assert.strictEqual(result.success, true);
        assert.strictEqual(result.outcome.stopReason, 'converged');
        assert.strictEqual(result.outcome.retryAttempted, true);
        assert.strictEqual(result.outcome.superseded, false);
        assert.strictEqual(result.outcome.converged, true);
    });

    test('a residual that survives the single retry stops as retryExhausted', async () => {
        const harness = createFenceHarness({ mode: ProxyMode.Off });
        const result = await withService({}, [diagnosticReport([residual()]), diagnosticReport([residual()])], service =>
            service.applyWithSafety('', false, { trigger: 'startup' }, fencedOffApply(harness))
        );

        assert.strictEqual(harness.realApplies, 2, 'bounded: exactly one retry');
        assert.strictEqual(result.success, false);
        assert.strictEqual(result.outcome.stopReason, 'retryExhausted');
        assert.strictEqual(result.outcome.converged, false);
        assert.deepStrictEqual(result.outcome.remainingBlockerIds, ['git.managedProxyResidual']);
        assert.deepStrictEqual(result.outcome.targetOutcomes, {
            git: 'cleared',
            vscode: 'cleared',
            npm: 'cleared',
            terminalEnv: 'cleared'
        });
        assert.ok(!JSON.stringify(result.outcome).includes('stale.example.com'), 'observed values stay out of the outcome');
    });

    test('a residual with automatic retry disabled stops as retryDisabled without a retry', async () => {
        const harness = createFenceHarness({ mode: ProxyMode.Off });
        const result = await withService({ automaticRetryEnabled: false }, [diagnosticReport([residual()])], service =>
            service.applyWithSafety('', false, { trigger: 'manual' }, fencedOffApply(harness))
        );

        assert.strictEqual(harness.realApplies, 1);
        assert.strictEqual(result.success, false);
        assert.strictEqual(result.outcome.stopReason, 'retryDisabled');
        assert.strictEqual(result.outcome.retryAttempted, false);
    });

    test('a desired-state change before the retry stops as superseded without writing', async () => {
        const harness = createFenceHarness({ mode: ProxyMode.Off });
        const apply = fencedOffApply(harness);
        let first = true;
        const result = await withService({}, [diagnosticReport([residual()])], service =>
            service.applyWithSafety('', false, { trigger: 'manual' }, async (proxyUrl, enabled, options) => {
                const applied = await apply(proxyUrl, enabled, options);
                if (first) {
                    first = false;
                    harness.state = {
                        ...harness.state,
                        mode: ProxyMode.Auto,
                        autoProxyUrl: 'http://proxy.example.com:8080',
                        revision: stateRevision(harness.state) + 1
                    };
                }
                return applied;
            })
        );

        assert.strictEqual(harness.realApplies, 1, 'the superseded retry must not write');
        assert.strictEqual(result.success, true, 'no work is owed for the replaced generation');
        assert.strictEqual(result.outcome.stopReason, 'superseded');
        assert.strictEqual(result.outcome.superseded, true);
        assert.strictEqual(result.outcome.retryAttempted, false);
        assert.strictEqual(result.outcome.converged, false, 'superseded is never reported as converged');
    });

    test('writes without fresh diagnostics stop as unverified, never converged', async () => {
        const result = await withService({ diagnosticsEnabled: false }, [], service =>
            service.applyWithSafety('', false, { trigger: 'manual' }, async () => detailedResult(true, [], false))
        );

        assert.strictEqual(result.success, true);
        assert.strictEqual(result.outcome.stopReason, 'unverified');
        assert.strictEqual(result.outcome.converged, undefined);
    });

    test('an older request finishing after a newer one does not replace its outcome', async () => {
        let releaseOlder: () => void = () => undefined;
        const olderGate = new Promise<void>(resolve => {
            releaseOlder = resolve;
        });
        await withService({}, [], async service => {
            const older = service.applyWithSafety('', false, { trigger: 'startup' }, async () => {
                await olderGate;
                return detailedResult(false, [{ target: 'Git', message: 'denied', errorType: 'CONFIG_ERROR' }], false);
            });
            const newer = await service.applyWithSafety('', false, { trigger: 'manual' }, async () =>
                detailedResult(true, [], false)
            );
            releaseOlder();
            const olderResult = await older;

            assert.strictEqual(olderResult.outcome.stopReason, 'notRetryable');
            assert.strictEqual(newer.outcome.stopReason, 'converged');
            assert.ok(olderResult.outcome.attempt < newer.outcome.attempt);
            assert.strictEqual(service.getLastOutcome()?.attempt, newer.outcome.attempt);
            assert.strictEqual(service.getLastOutcome()?.stopReason, 'converged');
        });
    });
});
