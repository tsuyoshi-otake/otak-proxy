/**
 * @file CommandRegistry
 * @description Centralized command registration and management
 *
 * Requirements:
 * - 1.1, 5.1: Commands must be registered before status bar display
 * - 2.2: Unified command registration
 * - 2.3: Error handling consistency
 */

import * as vscode from 'vscode';
import { FallbackCheck, ProxyActivity, ProxyMode, ProxyState, StateCommitResult, SystemProxyCheckOutcome } from '../core/types';
import { Logger } from '../utils/Logger';
import { CommandContext } from './types';
import { executeToggleProxy } from './ToggleProxyCommand';
import { executeConfigureUrl, showInvalidProxyUrl } from './ConfigureUrlCommand';
import { executeTestProxy } from './TestProxyCommand';
import { executeImportProxy } from './ImportProxyCommand';
import { executeToggleShowProxyUrl } from './ToggleShowProxyUrlCommand';
import { executeDiagnoseProxy } from './DiagnoseProxyCommand';
import type { RemediationOutcome } from '../remediation/RemediationOutcome';
import { executeResetWinHttpProxy } from '../remediation/WindowsProxyActionService';
import type { ProxyMonitorConfig } from '../monitoring/ProxyMonitor';
import { settingSecondsToMs } from '../monitoring/ProxyMonitorConfig';
import { getProxyPublicUrl, hasProxyCredentials, removeProxyCredentials, setRequiresAuthFromLiveUrls } from '../utils/ProxyStateSanitizer';
import { canonicalizeValidProxyUrl } from '../utils/ProxyUrlUtils';
import { I18nManager } from '../i18n/I18nManager';

/**
 * Configuration for CommandRegistry
 */
export interface CommandRegistryConfig {
    // Extension context
    context: vscode.ExtensionContext;

    // State management functions
    getProxyState: (context: vscode.ExtensionContext) => Promise<ProxyState>;
    /** Terminal record of the last apply in this window, shown by the diagnose command (#78). */
    getLastRemediationOutcome?: () => RemediationOutcome | undefined;
    saveProxyState: (context: vscode.ExtensionContext, state: ProxyState) => Promise<void>;
    /** Revision-checked desired-state commit for commands (#78). */
    commitProxyState: (context: vscode.ExtensionContext, expectedRevision: number, next: ProxyState) => Promise<StateCommitResult>;
    /** Publish a converged state to other windows after the apply finished. */
    publishProxyState: (context: vscode.ExtensionContext, state: ProxyState) => Promise<void>;
    getActiveProxyUrl: (state: ProxyState) => string;
    getNextMode: (currentMode: ProxyMode) => ProxyMode;

    // Proxy operations
    applyProxySettings: (url: string, enabled: boolean, context?: vscode.ExtensionContext, suppressSuccess?: boolean) => Promise<boolean>;
    setToggleActivity?: (activity: ProxyActivity | undefined) => void;
    updateStatusBar: (state: ProxyState) => void;
    checkAndUpdateSystemProxy: (context: vscode.ExtensionContext, signal?: AbortSignal) => Promise<SystemProxyCheckOutcome>;
    startSystemProxyMonitoring: (context: vscode.ExtensionContext, fallback?: FallbackCheck, signal?: AbortSignal) => Promise<void>;
    stopSystemProxyMonitoring: (context: vscode.ExtensionContext) => Promise<void>;

    // Utilities
    userNotifier: {
        showSuccess: (key: string, params?: Record<string, string>) => void;
        showWarning: (key: string, params?: Record<string, string>) => void;
        showError: (key: string, suggestions?: string[]) => void;
        showErrorWithDetails: (
            message: string,
            details: import('../errors/OutputChannelManager').ErrorDetails,
            suggestions?: string[],
            params?: Record<string, string>
        ) => Promise<void>;
        showProgressNotification: <T>(
            title: string,
            task: (progress: vscode.Progress<{ message?: string; increment?: number }>) => Promise<T>,
            cancellable?: boolean,
            onCancel?: () => void
        ) => Promise<T>;
    };
    sanitizer: {
        maskPassword: (url: string) => string;
    };

    // ProxyMonitor and SystemProxyDetector for config change handling
    proxyMonitor: {
        updateConfig: (config: Partial<ProxyMonitorConfig>) => void;
        triggerCheck: (source: 'config' | 'network' | 'polling' | 'focus') => void;
        /** Optional so existing test doubles do not have to implement it. */
        setWindowFocused?: (focused: boolean) => void;
    };
    systemProxyDetector: {
        updateDetectionPriority: (priority: string[]) => void;
    };
}

/**
 * CommandRegistry handles registration of all extension commands
 */
export class CommandRegistry {
    private config: CommandRegistryConfig;
    private commandContext: CommandContext;

    constructor(config: CommandRegistryConfig) {
        this.config = config;
        this.commandContext = this.createCommandContext();
    }

    /**
     * Create command context from config
     */
    private createCommandContext(): CommandContext {
        const { context } = this.config;
        return {
            extensionContext: context,
            getProxyState: () => this.config.getProxyState(context),
            saveProxyState: (state) => this.config.saveProxyState(context, state),
            commitProxyState: (expectedRevision, next) =>
                this.config.commitProxyState(context, expectedRevision, next),
            publishProxyState: (state) => this.config.publishProxyState(context, state),
            getActiveProxyUrl: this.config.getActiveProxyUrl,
            getNextMode: this.config.getNextMode,
            applyProxySettings: (url, enabled, suppressSuccess) => this.config.applyProxySettings(url, enabled, context, suppressSuccess),
            setToggleActivity: this.config.setToggleActivity,
            updateStatusBar: this.config.updateStatusBar,
            checkAndUpdateSystemProxy: signal => this.config.checkAndUpdateSystemProxy(context, signal),
            startSystemProxyMonitoring: (fallback, signal) => this.config.startSystemProxyMonitoring(context, fallback, signal),
            stopSystemProxyMonitoring: () => this.config.stopSystemProxyMonitoring(context),
            userNotifier: this.config.userNotifier,
            sanitizer: this.config.sanitizer
        };
    }

    /**
     * Register all commands
     * Requirement 1.1, 5.1: All commands must be registered before status bar display
     */
    registerAll(): void {
        const { context } = this.config;

        // Register main commands
        this.registerToggleProxy(context);
        this.registerConfigureUrl(context);
        this.registerTestProxy(context);
        this.registerImportProxy(context);
        this.registerToggleShowProxyUrl(context);
        this.registerDiagnoseProxy(context);
        this.registerResetWinHttpProxy(context);

        // Register listeners
        this.registerConfigChangeListener(context);
        this.registerWindowFocusListener(context);
    }

    /**
     * Register toggle proxy command
     */
    private registerToggleProxy(context: vscode.ExtensionContext): void {
        const disposable = vscode.commands.registerCommand(
            'otak-proxy.toggleProxy',
            async () => executeToggleProxy(this.commandContext)
        );
        context.subscriptions.push(disposable);
    }

    /**
     * Register configure URL command
     */
    private registerConfigureUrl(context: vscode.ExtensionContext): void {
        const disposable = vscode.commands.registerCommand(
            'otak-proxy.configureUrl',
            async () => executeConfigureUrl(this.commandContext)
        );
        context.subscriptions.push(disposable);
    }

    /**
     * Register test proxy command
     */
    private registerTestProxy(context: vscode.ExtensionContext): void {
        const disposable = vscode.commands.registerCommand(
            'otak-proxy.testProxy',
            async () => executeTestProxy(this.commandContext)
        );
        context.subscriptions.push(disposable);
    }

    /**
     * Register import proxy command
     */
    private registerImportProxy(context: vscode.ExtensionContext): void {
        const disposable = vscode.commands.registerCommand(
            'otak-proxy.importProxy',
            async () => executeImportProxy(this.commandContext)
        );
        context.subscriptions.push(disposable);
    }

    /**
     * Register command to toggle proxy URL visibility in the status bar
     */
    private registerToggleShowProxyUrl(context: vscode.ExtensionContext): void {
        const disposable = vscode.commands.registerCommand(
            'otak-proxy.toggleShowProxyUrl',
            async () => executeToggleShowProxyUrl(this.commandContext)
        );
        context.subscriptions.push(disposable);
    }

    private registerDiagnoseProxy(context: vscode.ExtensionContext): void {
        const disposable = vscode.commands.registerCommand(
            'otak-proxy.diagnoseProxy',
            async () => executeDiagnoseProxy(
                context,
                () => this.config.getProxyState(context),
                () => this.config.getLastRemediationOutcome?.()
            )
        );
        context.subscriptions.push(disposable);
    }

    private registerResetWinHttpProxy(context: vscode.ExtensionContext): void {
        const disposable = vscode.commands.registerCommand(
            'otak-proxy.resetWinHttpProxy',
            async () => executeResetWinHttpProxy()
        );
        context.subscriptions.push(disposable);
    }

    /**
     * Register configuration change listener
     */
    private registerConfigChangeListener(context: vscode.ExtensionContext): void {
        const disposable = vscode.workspace.onDidChangeConfiguration(async e => {
            if (e.affectsConfiguration('otakProxy.proxyUrl')) {
                try {
                    await this.handleProxyUrlChange();
                } catch {
                    // The settings event has no caller to observe a rejected save.
                    // Do not include the setting or raw storage error in a notice.
                    this.commandContext.userNotifier.showError('error.configureUrlFailed');
                }
            }

            if (e.affectsConfiguration('otakProxy.pollingInterval')) {
                this.handlePollingIntervalChange();
            }

            if (e.affectsConfiguration('otakProxy.detectionSourcePriority')) {
                this.handleDetectionPriorityChange();
            }

            if (e.affectsConfiguration('otakProxy.maxRetries')) {
                this.handleMaxRetriesChange();
            }

            if (
                e.affectsConfiguration('otakProxy.showProxyUrl') ||
                e.affectsConfiguration('otakProxy.statusBarTooltip')
            ) {
                await this.handleStatusBarDisplayChange();
            }
        });
        context.subscriptions.push(disposable);
    }

    /**
     * Handle proxy URL configuration change
     */
    private async handleProxyUrlChange(): Promise<void> {
        const configuredUrl = vscode.workspace.getConfiguration('otakProxy').get<string>('proxyUrl', '');
        // Store and apply the canonical form (#108). An invalid settings value
        // is rejected before save/publish with the same invalid-URL error the
        // Configure command shows.
        const canonicalUrl = configuredUrl ? canonicalizeValidProxyUrl(configuredUrl) : '';
        if (configuredUrl && canonicalUrl === undefined) {
            await showInvalidProxyUrl(this.commandContext, configuredUrl, I18nManager.getInstance());
            return;
        }
        const state = await this.commandContext.getProxyState();
        const newUrl = canonicalUrl ?? '';
        const newPublicUrl = removeProxyCredentials(newUrl) || newUrl;
        const newComparableUrl = getProxyPublicUrl(newUrl) || newUrl;
        const currentPublicUrl = getProxyPublicUrl(state.manualProxyUrl) || state.manualProxyUrl || '';

        if (newComparableUrl !== currentPublicUrl || (newUrl && hasProxyCredentials(newUrl))) {
            state.manualProxyUrl = newUrl;
            // Recompute the credential bookkeeping like the Configure command:
            // replacing a credential-bearing URL with a credential-free one
            // must not leave a sticky requiresAuth that makes every later
            // apply skip the credential-free fallback (#108).
            setRequiresAuthFromLiveUrls(state);
            await this.commandContext.saveProxyState(state);

            if (newUrl !== newPublicUrl) {
                await vscode.workspace.getConfiguration('otakProxy').update(
                    'proxyUrl',
                    newPublicUrl,
                    vscode.ConfigurationTarget.Global
                );
            }

            if (state.mode === ProxyMode.Manual) {
                await this.commandContext.applyProxySettings(newUrl, !!newUrl);
                this.commandContext.updateStatusBar(state);
            }
        }
    }

    /**
     * Handle polling interval change
     */
    private handlePollingIntervalChange(): void {
        const newInterval = vscode.workspace
            .getConfiguration('otakProxy')
            .get<unknown>('pollingInterval', 30);
        this.config.proxyMonitor.updateConfig({
            pollingInterval: settingSecondsToMs(newInterval)
        });
        Logger.info(`Polling interval setting changed to ${String(newInterval)}`);
    }

    /**
     * Handle detection source priority change
     */
    private handleDetectionPriorityChange(): void {
        const newPriority = vscode.workspace
            .getConfiguration('otakProxy')
            .get<string[]>('detectionSourcePriority', ['environment', 'vscode', 'platform']);
        this.config.systemProxyDetector.updateDetectionPriority(newPriority);
        this.config.proxyMonitor.updateConfig({
            detectionSourcePriority: newPriority
        });
        Logger.info(`Detection source priority updated to: ${newPriority.join(', ')}`);
    }

    /**
     * Handle max retries change
     */
    private handleMaxRetriesChange(): void {
        const newMaxRetries = vscode.workspace
            .getConfiguration('otakProxy')
            .get<unknown>('maxRetries', 3);
        this.config.proxyMonitor.updateConfig({
            maxRetries: newMaxRetries as number // raw setting value; the monitor normalizes it
        });
        Logger.info(`Max retries setting changed to ${String(newMaxRetries)}`);
    }

    /**
     * Handle status bar display configuration changes
     */
    private async handleStatusBarDisplayChange(): Promise<void> {
        const state = await this.commandContext.getProxyState();
        this.commandContext.updateStatusBar(state);
    }

    /**
     * Register window focus listener
     */
    private registerWindowFocusListener(context: vscode.ExtensionContext): void {
        const disposable = vscode.window.onDidChangeWindowState(async (windowState) => {
            // Let the monitor slow its timers down while nobody can see this
            // window's status bar, and speed them back up on refocus.
            this.config.proxyMonitor.setWindowFocused?.(windowState.focused);

            if (windowState.focused) {
                const state = await this.commandContext.getProxyState();
                if (state.mode === ProxyMode.Auto) {
                    this.config.proxyMonitor.triggerCheck('focus');
                }
            }
        });
        context.subscriptions.push(disposable);
    }
}

/**
 * Create and register all commands
 * This is a convenience function for backward compatibility
 */
export function createCommandRegistry(config: CommandRegistryConfig): CommandRegistry {
    const registry = new CommandRegistry(config);
    registry.registerAll();
    return registry;
}
