import * as vscode from 'vscode';
import { I18nManager } from '../i18n/I18nManager';
import { OutputChannelManager, ErrorDetails } from './OutputChannelManager';
import { NotificationThrottler } from './NotificationThrottler';
import { NotificationFormatter } from './NotificationFormatter';

/**
 * UserNotifier provides consistent user feedback through VSCode notifications.
 * Formats error messages with troubleshooting suggestions following the design document format.
 * Supports both direct messages and i18n message keys.
 * 
 * Enhanced with:
 * - Detailed error logging to output channel
 * - Notification throttling to prevent duplicates
 * - Message formatting for concise notifications
 * - Auto-close functionality for different notification types
 * - Progress notifications for long-running operations
 */
export class UserNotifier {
    private i18n: I18nManager;
    private outputManager: OutputChannelManager;
    private throttler: NotificationThrottler;

    constructor() {
        this.i18n = I18nManager.getInstance();
        this.outputManager = OutputChannelManager.getInstance();
        this.throttler = new NotificationThrottler();
    }

    /**
     * Shows an error message with optional troubleshooting suggestions
     * Enhanced with message formatting and throttling
     * @param message - The error message to display (can be a message key or direct text)
     * @param suggestions - Optional array of troubleshooting steps (can be message keys or direct text)
     * @param params - Optional parameters for message key substitution
     */
    showError(message: string, suggestions?: string[], params?: Record<string, string>): void {
        const translatedMessage = this.translateIfKey(message, params);
        const translatedSuggestions = suggestions?.map(s => this.translateIfKey(s));
        
        // Apply message formatting
        const summarizedMessage = NotificationFormatter.summarize(translatedMessage);
        const summarizedSuggestions = translatedSuggestions 
            ? NotificationFormatter.summarizeSuggestions(translatedSuggestions)
            : undefined;
        
        const formattedMessage = this.formatMessage(summarizedMessage, summarizedSuggestions);
        
        // Check throttling
        const throttleKey = this.throttleKey('error', message, params);
        // Git config lock errors can spam during repeated retries; throttle them harder.
        const isGitLockError = this.isGitLockError(translatedMessage);
        const throttleMs = isGitLockError ? 60000 : undefined;

        if (!this.throttler.shouldShow(throttleKey, throttleMs)) {
            // Still log to output channel even if throttled
            this.outputManager.logError(translatedMessage, {
                timestamp: new Date(),
                errorMessage: translatedMessage,
                suggestions: translatedSuggestions
            });
            return;
        }
        
        this.throttler.recordNotification(throttleKey);
        vscode.window.showErrorMessage(formattedMessage);
    }

    /**
     * Shows a success message with auto-close after 3 seconds
     * Uses setStatusBarMessage for auto-dismiss capability.
     * Throttled to prevent the same message key from spamming the status bar
     * when multiple code paths (sync, monitor, apply) trigger in quick succession.
     * @param message - The success message to display (can be a message key or direct text)
     * @param params - Optional parameters for message key substitution
     */
    showSuccess(message: string, params?: Record<string, string>): void {
        const throttleKey = this.throttleKey('success', message, params);
        if (!this.throttler.shouldShow(throttleKey)) {
            return;
        }
        this.throttler.recordNotification(throttleKey);

        const translatedMessage = this.translateIfKey(message, params);
        vscode.window.setStatusBarMessage(`$(check) ${translatedMessage}`, 3000);
    }

    /**
     * Shows a warning message with auto-close after 10 seconds
     * @param message - The warning message to display (can be a message key or direct text)
     * @param params - Optional parameters for message key substitution
     */
    showWarning(message: string, params?: Record<string, string>): void {
        const translatedMessage = this.translateIfKey(message, params);
        vscode.window.setStatusBarMessage(`$(warning) ${translatedMessage}`, 10000);
    }

    /**
     * Dedupe key of one notification: the message key plus its parameters, so
     * two messages that differ only in a parameter (for example two proxy URLs)
     * are both shown. A message without parameters is deduped by its key.
     */
    private throttleKey(kind: 'error' | 'success', message: string, params?: Record<string, string>): string {
        return params === undefined
            ? `${kind}:${message}`
            : `${kind}:${message}:${JSON.stringify(params)}`;
    }

    /**
     * Translate a message if it's a message key, otherwise return as-is
     * @param messageOrKey - Message key or direct text
     * @param params - Optional parameters for substitution
     * @returns Translated message or original text
     */
    private translateIfKey(messageOrKey: string, params?: Record<string, string>): string {
        // Check if it looks like a message key (contains dots and no spaces)
        if (messageOrKey.includes('.') && !messageOrKey.includes(' ')) {
            return this.i18n.t(messageOrKey, params);
        }
        // Otherwise, return as-is for backward compatibility
        return messageOrKey;
    }

    private isGitLockError(message: string): boolean {
        const lower = message.toLowerCase();
        return lower.includes('could not lock config file') ||
            lower.includes('git config file is locked') ||
            lower.includes('git configuration is already being updated') ||
            lower.includes('git 設定は別の');
    }

    /**
     * Shows an error message with detailed information logged to output channel
     * Includes a "Show Details" button to open the output channel
     * @param message - The error message to display (can be a message key or direct text)
     * @param details - Detailed error information to log
     * @param suggestions - Optional array of troubleshooting steps
     * @param params - Optional parameters for message key substitution
     */
    async showErrorWithDetails(
        message: string,
        details: ErrorDetails,
        suggestions?: string[],
        params?: Record<string, string>
    ): Promise<void> {
        const translatedMessage = this.translateIfKey(message, params);
        const translatedSuggestions = suggestions?.map(s => this.translateIfKey(s));
        
        // Log detailed information to output channel
        this.outputManager.logError(translatedMessage, {
            ...details,
            suggestions: translatedSuggestions
        });
        
        // Apply message formatting for notification
        const summarizedMessage = NotificationFormatter.summarize(translatedMessage);
        const summarizedSuggestions = translatedSuggestions 
            ? NotificationFormatter.summarizeSuggestions(translatedSuggestions)
            : undefined;
        
        const formattedMessage = this.formatMessage(summarizedMessage, summarizedSuggestions);
        
        // Check throttling
        const throttleKey = this.throttleKey('error', message, params);
        const isGitLockError = this.isGitLockError(translatedMessage);
        const throttleMs = isGitLockError ? 60000 : undefined;

        if (!this.throttler.shouldShow(throttleKey, throttleMs)) {
            return;
        }
        
        this.throttler.recordNotification(throttleKey);
        
        // Show error with "Show Details" button
        const showDetailsLabel = this.translateIfKey('action.showDetails');
        const action = await vscode.window.showErrorMessage(formattedMessage, showDetailsLabel);
        
        if (action === showDetailsLabel) {
            this.outputManager.show();
        }
    }

    /**
     * Shows a progress notification for long-running operations
     * @param title - The title of the progress notification
     * @param task - The task to execute with progress reporting
     * @param cancellable - Whether the operation can be cancelled
     * @returns Promise that resolves with the task result
     */
    async showProgressNotification<T>(
        title: string,
        task: (progress: vscode.Progress<{ message?: string; increment?: number }>) => Promise<T>,
        cancellable: boolean = false,
        onCancel?: () => void
    ): Promise<T> {
        return vscode.window.withProgress(
            {
                location: vscode.ProgressLocation.Notification,
                title,
                cancellable
            },
            async (progress, token) => {
                const subscription = onCancel && token?.onCancellationRequested(onCancel);
                try {
                    return await task(progress);
                } finally {
                    subscription?.dispose();
                }
            }
        );
    }

    /**
     * Formats a message with troubleshooting suggestions
     * @param message - The main message
     * @param suggestions - Optional array of suggestions
     * @returns Formatted message string
     */
    private formatMessage(message: string, suggestions?: string[]): string {
        if (!suggestions || suggestions.length === 0) {
            return message;
        }

        // Format: [Message]\n\n[Suggestions label]\n- [Suggestion 1]\n- [Suggestion 2]
        const suggestionText = suggestions.map(s => `• ${s}`).join('\n');
        return `${message}\n\n${this.i18n.t('label.suggestions')}\n${suggestionText}`;
    }
}
