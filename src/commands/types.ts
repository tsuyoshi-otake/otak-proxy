/**
 * @file Command Types
 * @description Type definitions for command execution context
 *
 * Requirements:
 * - 2.1: Provide context for command execution
 * - 2.3: Support error handling
 * - 2.4: Enable command independence
 */

import * as vscode from 'vscode';
import { FallbackCheck, ProxyActivity, ProxyMode, ProxyState, StateCommitResult, SystemProxyCheckOutcome } from '../core/types';

/**
 * Command execution context providing all dependencies needed by commands
 * This enables dependency injection for better testability
 */
export interface CommandContext {
    // Extension context
    extensionContext: vscode.ExtensionContext;

    // State management functions
    getProxyState: () => Promise<ProxyState>;
    saveProxyState: (state: ProxyState) => Promise<void>;
    /**
     * Revision-checked write used by commands that commit a desired state
     * before applying it. Writes `next` only when the stored revision is still
     * `expectedRevision` (#78).
     */
    commitProxyState: (expectedRevision: number, next: ProxyState) => Promise<StateCommitResult>;
    /**
     * Publishes a converged state to other windows. Distinct from
     * saveProxyState: the publish happens only once the apply finished, so
     * other windows never see an unapplied desired as converged.
     */
    publishProxyState: (state: ProxyState) => Promise<void>;
    getActiveProxyUrl: (state: ProxyState) => string;
    getNextMode: (currentMode: ProxyMode) => ProxyMode;

    // Proxy operations
    applyProxySettings: (url: string, enabled: boolean, suppressSuccess?: boolean) => Promise<boolean>;
    setToggleActivity?: (activity: ProxyActivity | undefined) => void;
    updateStatusBar: (state: ProxyState) => void;
    checkAndUpdateSystemProxy: (signal?: AbortSignal) => Promise<SystemProxyCheckOutcome>;
    startSystemProxyMonitoring: (fallback?: FallbackCheck, signal?: AbortSignal) => Promise<void>;
    stopSystemProxyMonitoring: () => Promise<void>;

    // Notification utilities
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

    // Sanitization
    sanitizer: {
        maskPassword: (url: string) => string;
    };
}

/**
 * Result of command execution
 */
export interface CommandResult {
    success: boolean;
    error?: Error;
}
