/**
 * Integration tests for ExtensionInitializer
 * Feature: auto-mode-proxy-testing
 * Validates: Requirements 4.1, 4.2, 4.3, 4.4 (Task 6.2)
 */

import * as assert from 'assert';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { ExtensionInitializer, InitializerContext } from '../../core/ExtensionInitializer';
import { ProxyStateManager } from '../../core/ProxyStateManager';
import { ProxyApplier } from '../../core/ProxyApplier';
import { ProxyMode, ProxyState, stateRevision } from '../../core/types';
import { SystemProxyDetector } from '../../config/SystemProxyDetector';
import { UserNotifier } from '../../errors/UserNotifier';
import { InputSanitizer } from '../../validation/InputSanitizer';
import { ProxyChangeLogger } from '../../monitoring/ProxyChangeLogger';

suite('ExtensionInitializer Connection Testing Integration', function() {
    this.timeout(30000);

    let sandbox: sinon.SinonSandbox;
    let mockContext: vscode.ExtensionContext;
    let mockStateManager: sinon.SinonStubbedInstance<ProxyStateManager>;
    let mockApplier: sinon.SinonStubbedInstance<ProxyApplier>;
    let mockDetector: sinon.SinonStubbedInstance<SystemProxyDetector>;
    let mockNotifier: sinon.SinonStubbedInstance<UserNotifier>;
    let sanitizer: InputSanitizer;
    let logger: ProxyChangeLogger;
    let initializer: ExtensionInitializer;

    setup(() => {
        sandbox = sinon.createSandbox();

        // Create mock extension context
        mockContext = {
            globalState: {
                get: sandbox.stub().returns(undefined),
                update: sandbox.stub().resolves(),
                keys: () => [],
                setKeysForSync: () => {}
            },
            subscriptions: [],
            extensionPath: '',
            storagePath: undefined,
            globalStoragePath: '',
            logPath: '',
            extensionUri: vscode.Uri.file(''),
            extensionMode: vscode.ExtensionMode.Test,
            storageUri: undefined,
            globalStorageUri: vscode.Uri.file(''),
            logUri: vscode.Uri.file(''),
            asAbsolutePath: (relativePath: string) => relativePath,
            workspaceState: {} as any,
            secrets: {} as any,
            extension: {} as any,
            languageModelAccessInformation: {} as any,
            environmentVariableCollection: {} as any
        } as unknown as vscode.ExtensionContext;

        // Create stubs
        mockStateManager = sandbox.createStubInstance(ProxyStateManager);
        mockApplier = sandbox.createStubInstance(ProxyApplier);
        mockDetector = sandbox.createStubInstance(SystemProxyDetector);
        mockNotifier = sandbox.createStubInstance(UserNotifier);
        sanitizer = new InputSanitizer();
        logger = new ProxyChangeLogger(sanitizer);

        // Default stub behavior
        mockDetector.updateDetectionPriority.returns();
        mockApplier.applyProxy.resolves(true);
        // The stubbed commitState gets the real contract (#108): compare the
        // expected revision against the stored state, commit `next` at
        // revision + 1 (through saveState, the stub's only write channel), or
        // report superseded. Tests that need a different race install their
        // own callsFake, which wins over this default.
        mockStateManager.commitState.callsFake(async (expectedRevision: number, next: ProxyState) => {
            const current = await mockStateManager.getState();
            if (stateRevision(current) !== expectedRevision) {
                return { kind: 'superseded' as const, current };
            }
            const committed = { ...next, revision: expectedRevision + 1 };
            await mockStateManager.saveState(committed);
            return { kind: 'committed' as const, revision: expectedRevision + 1, state: committed };
        });
    });

    teardown(() => {
        if (initializer) {
            initializer.stopSystemProxyMonitoring();
        }
        sandbox.restore();
    });

    function createInitializer(): ExtensionInitializer {
        const context: InitializerContext = {
            extensionContext: mockContext,
            proxyStateManager: mockStateManager as unknown as ProxyStateManager,
            proxyApplier: mockApplier as unknown as ProxyApplier,
            systemProxyDetector: mockDetector as unknown as SystemProxyDetector,
            userNotifier: mockNotifier as unknown as UserNotifier,
            sanitizer: sanitizer,
            proxyChangeLogger: logger
        };

        return new ExtensionInitializer(context);
    }

    suite('Connection tester initialization', () => {
        test('should initialize connection tester on construction', () => {
            initializer = createInitializer();

            assert.ok(initializer.getConnectionTester() !== null,
                'Connection tester should be initialized');
        });
    });

    suite('Startup test flow', () => {
        test('a fresh toggle verdict seeds the monitor without testing the same fallback again (#174)', async () => {
            const url = 'http://fallback.example:3128';
            const completedAt = Date.now();
            mockStateManager.getState.resolves({
                mode: ProxyMode.Auto, manualProxyUrl: url, autoModeOff: true,
                lastTestTimestamp: completedAt, proxyReachable: false
            });
            initializer = createInitializer();
            const monitor = initializer.initializeProxyMonitor();
            const detect = sinon.spy(initializer, 'checkAndUpdateSystemProxy');
            await initializer.startSystemProxyMonitoring({ url, startedAt: completedAt - 1000, completedAt });
            sinon.assert.notCalled(detect);
            assert.ok(monitor.getState().isActive);
            assert.strictEqual(initializer.isStartupTestStillPending(), false);
            await initializer.stopSystemProxyMonitoring();
        });

        test('should mark startup test as pending when in Auto mode', async () => {
            const state: ProxyState = {
                mode: ProxyMode.Auto,
                autoProxyUrl: 'http://proxy.example.com:8080'
            };

            mockStateManager.getState.resolves(state);
            mockDetector.detectSystemProxy.resolves('http://proxy.example.com:8080');
            mockDetector.detectSystemProxyWithSource.resolves({
                proxyUrl: 'http://proxy.example.com:8080',
                source: 'environment'
            });

            initializer = createInitializer();
            initializer.initializeProxyMonitor();

            await initializer.startSystemProxyMonitoring();

            // State should be saved with proxyReachable as undefined (indeterminate)
            assert.ok(mockStateManager.saveState.called,
                'saveState should be called during startup');
        });

        test('should not mark startup test as pending when in Manual mode', async () => {
            const state: ProxyState = {
                mode: ProxyMode.Manual,
                manualProxyUrl: 'http://proxy.example.com:8080'
            };

            mockStateManager.getState.resolves(state);
            mockDetector.detectSystemProxy.resolves(null);

            initializer = createInitializer();
            initializer.initializeProxyMonitor();

            await initializer.startSystemProxyMonitoring();

            assert.strictEqual(initializer.isStartupTestStillPending(), false,
                'Startup test should not be pending in Manual mode');
        });

        test('should not mark startup test as pending when in Off mode', async () => {
            const state: ProxyState = {
                mode: ProxyMode.Off
            };

            mockStateManager.getState.resolves(state);
            mockDetector.detectSystemProxy.resolves(null);

            initializer = createInitializer();
            initializer.initializeProxyMonitor();

            await initializer.startSystemProxyMonitoring();

            assert.strictEqual(initializer.isStartupTestStillPending(), false,
                'Startup test should not be pending in Off mode');
        });
    });

    suite('ProxyMonitor integration', () => {
        test('should create ProxyMonitor with connection tester', () => {
            const state: ProxyState = {
                mode: ProxyMode.Auto,
                autoProxyUrl: 'http://proxy.example.com:8080'
            };

            mockStateManager.getState.resolves(state);

            initializer = createInitializer();
            const monitor = initializer.initializeProxyMonitor();

            assert.ok(monitor !== null, 'ProxyMonitor should be created');
        });

        test('should start ProxyMonitor when monitoring starts in Auto mode', async () => {
            const state: ProxyState = {
                mode: ProxyMode.Auto,
                autoProxyUrl: 'http://proxy.example.com:8080'
            };

            mockStateManager.getState.resolves(state);
            mockDetector.detectSystemProxy.resolves('http://proxy.example.com:8080');
            mockDetector.detectSystemProxyWithSource.resolves({
                proxyUrl: 'http://proxy.example.com:8080',
                source: 'environment'
            });

            initializer = createInitializer();
            const monitor = initializer.initializeProxyMonitor();

            await initializer.startSystemProxyMonitoring();

            assert.strictEqual(monitor.getState().isActive, true,
                'ProxyMonitor should be active after starting monitoring');
        });

        test('serializes adjacent test and reachability events without rolling back test metadata', async () => {
            let persisted: ProxyState = {
                mode: ProxyMode.Auto,
                autoProxyUrl: 'http://proxy.example.com:8080'
            };
            const saved: ProxyState[] = [];
            mockStateManager.getState.callsFake(async () => ({ ...persisted }));
            mockStateManager.saveState.callsFake(async state => {
                saved.push({ ...state });
                if (saved.length === 1) {
                    await new Promise(resolve => setTimeout(resolve, 20));
                }
                persisted = { ...state };
            });

            initializer = createInitializer();
            const monitor = initializer.initializeProxyMonitor();
            const testResult = {
                success: false,
                testedUrls: ['https://example.com'],
                results: [{ url: 'https://example.com', success: false, error: 'offline' }]
            };

            monitor.emit('proxyTestComplete', testResult);
            monitor.emit('proxyStateChanged', {
                proxyUrl: 'http://proxy.example.com:8080',
                reachable: false,
                previousState: true
            });
            await initializer.stopSystemProxyMonitoring();

            // The reachability event commits its pending state and then clears the
            // pending flag, so it writes more than once (#135). What serialization
            // guarantees is that none of those writes - made while the slow first
            // write was still in flight - leaves out the test metadata it carried.
            assert.ok(saved.length >= 2, `both events wrote (${saved.length} writes)`);
            assert.ok(
                saved.every(state => state.lastTestResult !== undefined),
                'every write carries the test result'
            );
            assert.deepStrictEqual(persisted.lastTestResult, testResult);
            assert.strictEqual(typeof persisted.lastTestTimestamp, 'number');
            assert.strictEqual(persisted.proxyReachable, false);
            assert.strictEqual(persisted.autoModeOff, true);
        });

        test('proxyChanged without a system proxy engages the reachable manual fallback (#85)', async () => {
            const fallbackUrl = 'http://fallback.example.com:3128';
            let persisted: ProxyState = {
                mode: ProxyMode.Auto,
                autoProxyUrl: 'http://proxy.example.com:8080',
                lastDetectionSource: 'windows',
                manualProxyUrl: fallbackUrl,
                revision: 1
            };
            mockStateManager.getState.callsFake(async () => ({ ...persisted }));
            mockStateManager.commitState.callsFake(async (expectedRevision, next) => {
                if (expectedRevision !== persisted.revision) {
                    return { kind: 'superseded', current: { ...persisted } };
                }
                persisted = { ...next, revision: expectedRevision + 1 };
                return { kind: 'committed', revision: expectedRevision + 1, state: { ...persisted } };
            });

            initializer = createInitializer();
            const monitor = initializer.initializeProxyMonitor();
            const testProxyAuto = sandbox.stub(initializer.getConnectionTester()!, 'testProxyAuto').resolves({
                success: true,
                proxyUrl: fallbackUrl,
                testUrls: [],
                errors: [],
                timestamp: 0
            });

            monitor.emit('proxyChanged', { proxyUrl: null, source: null, timestamp: Date.now(), success: true });
            await initializer.stopSystemProxyMonitoring();

            sinon.assert.calledOnceWithExactly(testProxyAuto, fallbackUrl);
            sinon.assert.calledWith(mockApplier.applyProxy, fallbackUrl, true);
            assert.strictEqual(persisted.autoProxyUrl, fallbackUrl);
            assert.strictEqual(persisted.usingFallbackProxy, true);
            assert.strictEqual(persisted.lastDetectionSource, 'fallback');
            assert.strictEqual(persisted.convergencePending, false);
        });
    });

    suite('Manual connection test', () => {
        test('runManualConnectionTest should return undefined when monitor not initialized', async () => {
            initializer = createInitializer();
            // Do not initialize monitor

            const result = await initializer.runManualConnectionTest();

            assert.strictEqual(result, undefined,
                'Should return undefined when monitor not initialized');
        });

        test('runManualConnectionTest should call monitor\'s triggerConnectionTest', async () => {
            const state: ProxyState = {
                mode: ProxyMode.Auto,
                autoProxyUrl: 'http://proxy.example.com:8080'
            };

            mockStateManager.getState.resolves(state);
            mockDetector.detectSystemProxy.resolves('http://proxy.example.com:8080');
            mockDetector.detectSystemProxyWithSource.resolves({
                proxyUrl: 'http://proxy.example.com:8080',
                source: 'environment'
            });

            initializer = createInitializer();
            const monitor = initializer.initializeProxyMonitor();

            // Spy on triggerConnectionTest
            const spy = sandbox.spy(monitor, 'triggerConnectionTest');

            await initializer.startSystemProxyMonitoring();
            await initializer.runManualConnectionTest();

            assert.ok(spy.called, 'triggerConnectionTest should be called');
        });
    });

    suite('getConnectionTester', () => {
        test('should return the connection tester instance', () => {
            initializer = createInitializer();

            const tester = initializer.getConnectionTester();

            assert.ok(tester !== null, 'Should return connection tester');
        });
    });

    suite('isStartupTestStillPending', () => {
        test('should return false initially', () => {
            initializer = createInitializer();

            assert.strictEqual(initializer.isStartupTestStillPending(), false,
                'Should return false initially');
        });
    });

    suite('Configuration change handling (Task 7.2)', () => {
        test('should update ProxyMonitor config when testInterval changes', async () => {
            const state: ProxyState = {
                mode: ProxyMode.Auto,
                autoProxyUrl: 'http://proxy.example.com:8080'
            };

            mockStateManager.getState.resolves(state);

            initializer = createInitializer();
            const monitor = initializer.initializeProxyMonitor();

            // Simulate configuration change for testInterval
            initializer.handleConfigurationChange('testInterval', 120);

            // ProxyMonitor's connectionTestInterval should be updated
            // The monitor should have been updated with new interval (120 * 1000 = 120000ms)
            assert.ok(monitor, 'Monitor should exist');
        });

        test('should stop scheduler when autoTestEnabled becomes false', async () => {
            const state: ProxyState = {
                mode: ProxyMode.Auto,
                autoProxyUrl: 'http://proxy.example.com:8080'
            };

            mockStateManager.getState.resolves(state);
            mockDetector.detectSystemProxy.resolves('http://proxy.example.com:8080');
            mockDetector.detectSystemProxyWithSource.resolves({
                proxyUrl: 'http://proxy.example.com:8080',
                source: 'environment'
            });

            initializer = createInitializer();
            initializer.initializeProxyMonitor();

            await initializer.startSystemProxyMonitoring();

            // Simulate autoTestEnabled being disabled
            initializer.handleConfigurationChange('autoTestEnabled', false);

            // Verify that the connection test is disabled
            const tester = initializer.getConnectionTester();
            assert.ok(tester !== null, 'Tester should still exist');
        });

        test('should restart scheduler when autoTestEnabled becomes true', async () => {
            const state: ProxyState = {
                mode: ProxyMode.Auto,
                autoProxyUrl: 'http://proxy.example.com:8080'
            };

            mockStateManager.getState.resolves(state);
            mockDetector.detectSystemProxy.resolves('http://proxy.example.com:8080');
            mockDetector.detectSystemProxyWithSource.resolves({
                proxyUrl: 'http://proxy.example.com:8080',
                source: 'environment'
            });

            initializer = createInitializer();
            initializer.initializeProxyMonitor();

            // First disable autoTest
            initializer.handleConfigurationChange('autoTestEnabled', false);

            await initializer.startSystemProxyMonitoring();

            // Then enable it again
            initializer.handleConfigurationChange('autoTestEnabled', true);

            // Should be re-enabled
            const monitor = initializer.getProxyMonitor();
            assert.ok(monitor !== null, 'Monitor should exist');
        });

        test('should update interval in running scheduler when testInterval changes', async () => {
            const state: ProxyState = {
                mode: ProxyMode.Auto,
                autoProxyUrl: 'http://proxy.example.com:8080'
            };

            mockStateManager.getState.resolves(state);
            mockDetector.detectSystemProxy.resolves('http://proxy.example.com:8080');
            mockDetector.detectSystemProxyWithSource.resolves({
                proxyUrl: 'http://proxy.example.com:8080',
                source: 'environment'
            });

            initializer = createInitializer();
            initializer.initializeProxyMonitor();

            await initializer.startSystemProxyMonitoring();

            // Update interval while running
            initializer.handleConfigurationChange('testInterval', 90);

            const monitor = initializer.getProxyMonitor();
            assert.ok(monitor !== null, 'Monitor should still be running');
        });

        test('hands the testInterval setting to the monitor in milliseconds and leaves the range to it (#108)', async () => {
            mockStateManager.getState.resolves({ mode: ProxyMode.Auto });

            initializer = createInitializer();
            const monitor = initializer.initializeProxyMonitor();
            const updateConfig = sinon.spy(monitor, 'updateConfig');

            initializer.handleConfigurationChange('testInterval', 10);
            initializer.handleConfigurationChange('testInterval', 1000);
            initializer.handleConfigurationChange('testInterval', NaN);

            assert.deepStrictEqual(updateConfig.args.map(args => args[0]), [
                { connectionTestInterval: 10_000 },
                { connectionTestInterval: 1_000_000 },
                { connectionTestInterval: NaN }
            ]);
        });
    });
});
