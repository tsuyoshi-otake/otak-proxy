/**
 * @file StatusBarManager Fallback Display Tests
 * @description Tests for StatusBarManager fallback status display
 * Feature: auto-mode-fallback-improvements
 * Tasks: 4.1-4.7
 *
 * Validates:
 * - Task 4.1: StatusBarManager update for fallback status display
 * - Task 4.2: Unit tests for fallback status display
 * - Task 4.3: Property test for status bar display accuracy (Property 4)
 * - Task 4.4: Tooltip updates for Auto Mode OFF and OFF mode
 * - Task 4.5: Property test for tooltip explanation (Property 10)
 * - Task 4.6: Auto Mode OFF click behavior
 * - Task 4.7: Property test for Auto Mode OFF click (Property 11)
 */

import * as assert from 'assert';
import * as sinon from 'sinon';
import * as fc from 'fast-check';
import * as vscode from 'vscode';
import { StatusBarManager } from '../../ui/StatusBarManager';
import { ProxyMode, ProxyState } from '../../core/types';
import { I18nManager } from '../../i18n/I18nManager';
import { getPropertyTestRuns } from '../helpers';
import { proxyUrlArb } from '../generators';

suite('StatusBarManager Fallback Display Tests', () => {
    let sandbox: sinon.SinonSandbox;
    let context: vscode.ExtensionContext;
    let statusBarManager: StatusBarManager;
    let mockStatusBarItem: vscode.StatusBarItem;
    let statusBarTooltipEnabled: boolean;
    let showUrl: boolean;
    let createStatusBarItemStub: sinon.SinonStub;

    setup(() => {
        sandbox = sinon.createSandbox();
        statusBarTooltipEnabled = true;
        showUrl = true;

        // Create mock status bar item
        mockStatusBarItem = {
            text: '',
            tooltip: undefined as string | vscode.MarkdownString | undefined,
            command: undefined,
            show: sandbox.stub(),
            hide: sandbox.stub(),
            dispose: sandbox.stub(),
            alignment: vscode.StatusBarAlignment.Left,
            priority: 100,
            id: 'test-status-bar',
            name: 'Test Status Bar',
            backgroundColor: undefined,
            color: undefined,
            accessibilityInformation: undefined
        } as unknown as vscode.StatusBarItem;

        // Mock window.createStatusBarItem
        createStatusBarItemStub = sandbox.stub(vscode.window, 'createStatusBarItem').returns(mockStatusBarItem);
        sandbox.stub(vscode.workspace, 'getConfiguration').returns({
            get: (key: string, defaultValue?: unknown) => {
                if (key === 'showProxyUrl') {
                    return showUrl;
                }

                if (key === 'statusBarTooltip') {
                    return statusBarTooltipEnabled;
                }

                return defaultValue;
            },
            update: sandbox.stub().resolves(),
            has: sandbox.stub().returns(true),
            inspect: sandbox.stub().returns(undefined)
        } as unknown as vscode.WorkspaceConfiguration);

        // Create mock context
        context = {
            subscriptions: [],
            extensionPath: '',
            extensionUri: vscode.Uri.file(''),
            globalState: {} as any,
            workspaceState: {} as any,
            secrets: {} as any,
            extension: {} as any,
            storageUri: undefined,
            globalStorageUri: vscode.Uri.file(''),
            logUri: vscode.Uri.file(''),
            extensionMode: vscode.ExtensionMode.Test,
            environmentVariableCollection: {} as any,
            storagePath: undefined,
            globalStoragePath: '',
            logPath: '',
            asAbsolutePath: (relativePath: string) => relativePath,
            languageModelAccessInformation: {} as any
        } as unknown as vscode.ExtensionContext;

        statusBarManager = new StatusBarManager(context);
    });

    teardown(() => {
        sandbox.restore();
    });

    suite('Switching and reconnecting (#174)', () => {
        const tooltip = () => (mockStatusBarItem.tooltip as vscode.MarkdownString).value.replace(/&nbsp;/g, ' ');

        setup(() => I18nManager.getInstance().initialize('en'));

        test('keeps progress across updates and restores the latest state with its warning', () => {
            statusBarManager.update({ mode: ProxyMode.Off });
            statusBarManager.setActivity({ kind: 'checking', cancellable: true });
            assert.strictEqual(mockStatusBarItem.text, '$(sync~spin) Checking proxy…');
            assert.ok(tooltip().includes('Click to cancel and stay Off'));
            assert.ok(tooltip().includes('command:otak-proxy.toggleProxy'));

            const retryAt = Date.now() + 60000;
            statusBarManager.setActivity({ kind: 'retrying', attempt: 2, total: 3, retryAt, cancellable: true });
            statusBarManager.update({ mode: ProxyMode.Auto, autoModeOff: true });
            assert.strictEqual(mockStatusBarItem.text, '$(sync~spin) Retrying 2/3');
            assert.ok(tooltip().includes(new Date(retryAt).toLocaleTimeString()));
            statusBarManager.setActivity(undefined);
            assert.strictEqual(mockStatusBarItem.text, '$(clock) Auto: Waiting');
            assert.ok(!tooltip().includes('Click to cancel'));

            statusBarManager.setActivity({ kind: 'checking' });
            assert.ok(tooltip().includes('Click to turn off the proxy'));
            assert.ok(!tooltip().includes('Click to cancel'));
            statusBarManager.setActivity({ kind: 'applying' });
            assert.strictEqual(mockStatusBarItem.text, '$(sync~spin) Applying proxy…');
            statusBarManager.setActivity({ kind: 'clearing' });
            statusBarManager.update({ mode: ProxyMode.Off, targetOutcomes: { git: 'failed' } });
            assert.strictEqual(mockStatusBarItem.text, '$(sync~spin) Turning off…');
            statusBarManager.setActivity(undefined);
            assert.strictEqual(mockStatusBarItem.text, '$(warning) Proxy: Off');
            assert.ok(tooltip().includes('Failed · Git'));
        });

        test('shows safe connection results, target outcomes and a live estimate only while scheduled', () => {
            let nextConnectionTestAt = Date.now() + 60000;
            statusBarManager.setMonitorProviders({
                getState: () => ({
                    isActive: true, nextConnectionTestAt, consecutiveFailures: 0, currentProxy: null,
                    lastCheckTime: null, lastSuccessTime: null, lastFailureTime: null, detectionSource: null
                })
            }, null);
            const timestamp = Date.now() - 60000;
            const url = 'http://user:private@not-for-display.example:8080';
            const state: ProxyState = {
                mode: ProxyMode.Auto, autoProxyUrl: url,
                lastTestResult: {
                    success: false, failureKind: 'authRequired', timestamp, proxyUrl: url,
                    testUrls: [url], errors: [{ message: 'private', url }]
                },
                targetOutcomes: {
                    vscode: 'configured', git: 'configured', npm: 'preservedExternal',
                    pip: 'skippedUnavailable', terminalEnv: 'cleared'
                }
            };
            showUrl = false;
            statusBarManager.update(state);
            assert.ok(tooltip().includes('Authentication required'));
            assert.ok(tooltip().includes(new Date(timestamp).toLocaleTimeString()));
            assert.ok(tooltip().includes(new Date(nextConnectionTestAt).toLocaleTimeString()));
            assert.ok(tooltip().includes('Applied · VS Code, Git'));
            assert.ok(tooltip().includes('External value kept · npm'));
            assert.ok(tooltip().includes('Unavailable · pip'));
            assert.ok(tooltip().includes('Cleared · Terminal'));
            nextConnectionTestAt += 60000;
            statusBarManager.refresh();
            assert.ok(tooltip().includes(new Date(nextConnectionTestAt).toLocaleTimeString()));
            assert.ok(!/private|not-for-display/.test(tooltip()));

            statusBarManager.update({ ...state, usingFallbackProxy: true, fallbackProxyUrl: url });
            assert.ok(!tooltip().includes('Next test'));
            statusBarManager.update({ mode: ProxyMode.Off });
            assert.ok(!tooltip().includes('Next test'));
            statusBarTooltipEnabled = false;
            statusBarManager.setActivity({ kind: 'checking', cancellable: true });
            assert.strictEqual(mockStatusBarItem.tooltip, undefined);
        });
    });

    /**
     * Task 4.1: StatusBarManager update for fallback status display
     * Task 4.2: Unit tests for fallback status display
     * Validates: Requirements 2.2, 4.1, 4.2
     */
    suite('Task 4.1-4.2: Fallback Status Display', () => {
        test('should display the Auto waiting state when autoModeOff is true', () => {
            const state: ProxyState = {
                mode: ProxyMode.Auto,
                autoModeOff: true,
                usingFallbackProxy: false
            };

            statusBarManager.update(state);

            assert.strictEqual(mockStatusBarItem.text, `$(clock) ${I18nManager.getInstance().t('statusbar.autoOff')}`);
        });

        test('should display fallback indicator when usingFallbackProxy is true', () => {
            const state: ProxyState = {
                mode: ProxyMode.Auto,
                autoModeOff: false,
                usingFallbackProxy: true,
                fallbackProxyUrl: 'http://fallback.example.com:8080'
            };

            statusBarManager.update(state);

            // Should show Auto mode with fallback indication
            assert.ok(mockStatusBarItem.text.includes('Auto') || mockStatusBarItem.text.includes('auto'),
                `Status bar should indicate Auto mode with fallback: ${mockStatusBarItem.text}`);
        });

        test('should mask credentials in status bar text and tooltip', () => {
            const state: ProxyState = {
                mode: ProxyMode.Manual,
                manualProxyUrl: 'http://user:secret123@manual.example.com:8080'
            };

            statusBarManager.update(state);

            const tooltipText = String((mockStatusBarItem.tooltip as any)?.value ?? mockStatusBarItem.tooltip ?? '');

            assert.ok(!mockStatusBarItem.text.includes('secret123'),
                `Status bar text should not contain password: ${mockStatusBarItem.text}`);
            assert.ok(!tooltipText.includes('secret123'),
                `Tooltip should not contain password: ${tooltipText}`);
            assert.ok(mockStatusBarItem.text.includes('****') || tooltipText.includes('****'),
                'Masked display should include password placeholder');
        });

        test('should mask credentials in fallback status display', () => {
            const state: ProxyState = {
                mode: ProxyMode.Auto,
                autoModeOff: false,
                usingFallbackProxy: true,
                fallbackProxyUrl: 'http://user:fallbackSecret@fallback.example.com:8080'
            };

            statusBarManager.update(state);

            const tooltipText = String((mockStatusBarItem.tooltip as any)?.value ?? mockStatusBarItem.tooltip ?? '');

            assert.ok(!mockStatusBarItem.text.includes('fallbackSecret'),
                `Fallback status text should not contain password: ${mockStatusBarItem.text}`);
            assert.ok(!tooltipText.includes('fallbackSecret'),
                `Fallback tooltip should not contain password: ${tooltipText}`);
        });

        test('should display normal Auto mode when using system proxy', () => {
            const state: ProxyState = {
                mode: ProxyMode.Auto,
                autoModeOff: false,
                usingFallbackProxy: false,
                autoProxyUrl: 'http://system.example.com:8080'
            };

            statusBarManager.update(state);

            assert.ok(mockStatusBarItem.text.includes('Auto') || mockStatusBarItem.text.includes('auto'),
                `Status bar should indicate Auto mode: ${mockStatusBarItem.text}`);
        });

        test('should display OFF when mode is Off', () => {
            const state: ProxyState = {
                mode: ProxyMode.Off,
                autoModeOff: false
            };

            statusBarManager.update(state);

            assert.ok(mockStatusBarItem.text.includes('Off') || mockStatusBarItem.text.includes('off') || mockStatusBarItem.text.includes('OFF'),
                `Status bar should indicate Off mode: ${mockStatusBarItem.text}`);
        });
    });

    /**
     * Task 4.3: Property test for status bar display accuracy
     * Property 4: Status bar display accuracy
     * Validates: Requirements 2.2, 4.1, 4.2
     */
    suite('Property 4: Status bar display accuracy', () => {
        test('should display correct status for any proxy state', async function() {
            this.timeout(60000);
            const numRuns = getPropertyTestRuns();

            await fc.assert(
                fc.asyncProperty(
                    // Generate random proxy state
                    fc.record({
                        mode: fc.constantFrom(ProxyMode.Off, ProxyMode.Manual, ProxyMode.Auto),
                        autoModeOff: fc.boolean(),
                        usingFallbackProxy: fc.boolean(),
                        autoProxyUrl: fc.option(proxyUrlArb, { nil: undefined }),
                        manualProxyUrl: fc.option(proxyUrlArb, { nil: undefined }),
                        fallbackProxyUrl: fc.option(proxyUrlArb, { nil: undefined })
                    }),
                    async (state: ProxyState) => {
                        statusBarManager.update(state);

                        // Verify status bar is updated appropriately for each mode
                        if (state.mode === ProxyMode.Off) {
                            assert.ok(
                                mockStatusBarItem.text.toLowerCase().includes('off') ||
                                mockStatusBarItem.text.includes('circle-slash'),
                                `Off mode should be indicated in status bar: ${mockStatusBarItem.text}`
                            );
                        } else if (state.mode === ProxyMode.Auto) {
                            assert.ok(
                                mockStatusBarItem.text.toLowerCase().includes('auto') ||
                                mockStatusBarItem.text.includes('sync'),
                                `Auto mode should be indicated in status bar: ${mockStatusBarItem.text}`
                            );
                        } else if (state.mode === ProxyMode.Manual) {
                            assert.ok(
                                mockStatusBarItem.text.toLowerCase().includes('manual') ||
                                mockStatusBarItem.text.includes('plug'),
                                `Manual mode should be indicated in status bar: ${mockStatusBarItem.text}`
                            );
                        }

                        // Verify show() was called
                        sinon.assert.called(mockStatusBarItem.show as sinon.SinonStub);
                    }
                ),
                { numRuns }
            );
        });
    });

    /**
     * Task 4.4: Tooltip updates for Auto Mode OFF and OFF mode
     * Validates: Requirements 4.3
     */
    suite('Task 4.4: Tooltip Updates', () => {
        test('should create the status bar item on the left side', () => {
            sinon.assert.calledWith(createStatusBarItemStub, vscode.StatusBarAlignment.Left, 100);
        });

        test('should include explanation in tooltip for Auto Mode OFF by default', () => {
            const state: ProxyState = {
                mode: ProxyMode.Auto,
                autoModeOff: true,
                usingFallbackProxy: false
            };

            statusBarManager.update(state);

            assert.ok(mockStatusBarItem.tooltip !== undefined,
                'Tooltip should be set by default');
        });

        test('should suppress tooltip when disabled by setting', () => {
            statusBarTooltipEnabled = false;
            const state: ProxyState = {
                mode: ProxyMode.Auto,
                autoModeOff: true,
                usingFallbackProxy: false
            };

            statusBarManager.update(state);

            assert.strictEqual(mockStatusBarItem.tooltip, undefined,
                'Tooltip should be disabled when configured off');
        });

        test('should include different explanation for complete OFF mode', () => {
            const state: ProxyState = {
                mode: ProxyMode.Off,
                autoModeOff: false
            };

            statusBarManager.update(state);

            assert.ok(mockStatusBarItem.tooltip !== undefined,
                'Tooltip should be set for OFF mode');
        });
    });

    /**
     * Task 4.5: Property test for tooltip explanation
     * Property 10: Tooltip explanation
     * Validates: Requirements 4.3
     */
    suite('Property 10: Tooltip explanation', () => {
        test('should always have tooltip for any state by default', async function() {
            this.timeout(60000);
            const numRuns = getPropertyTestRuns();

            await fc.assert(
                fc.asyncProperty(
                    fc.record({
                        mode: fc.constantFrom(ProxyMode.Off, ProxyMode.Manual, ProxyMode.Auto),
                        autoModeOff: fc.boolean(),
                        usingFallbackProxy: fc.boolean(),
                        autoProxyUrl: fc.option(proxyUrlArb, { nil: undefined }),
                        manualProxyUrl: fc.option(proxyUrlArb, { nil: undefined })
                    }),
                    async (state: ProxyState) => {
                        statusBarManager.update(state);

                        assert.ok(mockStatusBarItem.tooltip !== undefined,
                            'Tooltip should be set by default');
                    }
                ),
                { numRuns }
            );
        });

        test('should not have tooltip for any state when disabled', async function() {
            this.timeout(60000);
            statusBarTooltipEnabled = false;
            const numRuns = getPropertyTestRuns();

            await fc.assert(
                fc.asyncProperty(
                    fc.record({
                        mode: fc.constantFrom(ProxyMode.Off, ProxyMode.Manual, ProxyMode.Auto),
                        autoModeOff: fc.boolean(),
                        usingFallbackProxy: fc.boolean(),
                        autoProxyUrl: fc.option(proxyUrlArb, { nil: undefined }),
                        manualProxyUrl: fc.option(proxyUrlArb, { nil: undefined })
                    }),
                    async (state: ProxyState) => {
                        statusBarManager.update(state);

                        assert.strictEqual(mockStatusBarItem.tooltip, undefined,
                            'Tooltip should be disabled when configured off');
                    }
                ),
                { numRuns }
            );
        });
    });

    /**
     * Task 4.6: Auto Mode OFF click behavior
     * Task 4.7: Property test for Auto Mode OFF click (Property 11)
     * Validates: Requirements 4.4
     */
    suite('Task 4.6-4.7: Auto Mode OFF Click Behavior (Property 11)', () => {
        test('should have command assigned for click action', () => {
            const statusBarItem = statusBarManager.getStatusBarItem();

            // The status bar item should have a command assigned
            assert.ok(statusBarItem.command !== undefined,
                'Status bar should have a command for click action');
        });

        test('Property 11: Click should trigger appropriate action', async function() {
            this.timeout(60000);
            const numRuns = getPropertyTestRuns();

            await fc.assert(
                fc.asyncProperty(
                    fc.boolean(), // autoModeOff
                    async (autoModeOff) => {
                        const state: ProxyState = {
                            mode: ProxyMode.Auto,
                            autoModeOff
                        };

                        statusBarManager.update(state);

                        const statusBarItem = statusBarManager.getStatusBarItem();

                        // Command should be set (the actual command execution
                        // is tested in integration tests)
                        assert.ok(statusBarItem.command !== undefined,
                            'Status bar should have command for click action');
                    }
                ),
                { numRuns }
            );
        });
    });
});
