import * as vscode from 'vscode';
import { GitConfigManager, GitProxyKey } from '../config/GitConfigManager';
import { VscodeConfigManager } from '../config/VscodeConfigManager';
import { NpmConfigManager, NpmProxyKey } from '../config/NpmConfigManager';
import { PipConfigManager } from '../config/PipConfigManager';
import { TerminalEnvConfigManager } from '../config/TerminalEnvConfigManager';
import { ProxyUrlValidator } from '../validation/ProxyUrlValidator';
import { InputSanitizer } from '../validation/InputSanitizer';
import { UserNotifier } from '../errors/UserNotifier';
import { ErrorAggregator } from '../errors/ErrorAggregator';
import { I18nManager } from '../i18n/I18nManager';
import { Logger } from '../utils/Logger';
import { ProxyStateManager } from './ProxyStateManager';
import {
    ProxyApplierOptions,
    ProxyApplyDetailedResult,
    ProxyApplyOptions,
    ProxyConfigResults,
    ProxyConfigStatusReporter,
    ProxyConfigTarget,
    ProxyConfigTargetUpdateResult,
    ProxyOwnershipInspection,
    ProxyOwnershipObservation,
    OwnedTargetUnsetRequest
} from './ProxyApplierTypes';
import { updateProxyConfigTargetDetailed } from './ProxyConfigTargetRunner';
import { LogicalGeneration, captureLogicalGeneration } from './LogicalGeneration';
import { saveProxyConfigResults } from './ProxyConfigStateTracker';
import { ProxyState } from './types';
import { buildProxyValidationSuggestions } from './ProxyValidationMessages';
import {
    showAggregatedErrors,
    showProxyConfigured,
    showProxyDisabled,
    showProxyDisableUnverified
} from './ProxyApplierNotifications';
import { ApplyOwnership, ownershipForApply, TargetOwnershipStore } from './TargetOwnershipStore';
import { hasProxyCredentials, removeProxyCredentials } from '../utils/ProxyStateSanitizer';
import { isPerSchemeProxy } from '../config/DetectedProxyValue';
import { splitCapabilityIssues, vscodeRemoteNotWritableIssue } from './ProxyTargetCapability';
import { ProxyIssue } from './v3Types';

/**
 * Outcome of an Off that removed everything it could prove it owns. A value
 * whose ownership could not be verified outranks one known to be external:
 * the user can still act on it (see warning.proxyOffUnverified).
 */
function keptOutcome(
    preservedExternal: boolean,
    unverified: ReadonlySet<string>
): Pick<ProxyConfigTargetUpdateResult, 'outcome' | 'unverifiedTargetIds'> {
    if (unverified.size > 0) {
        return { outcome: 'ownershipUnverified', unverifiedTargetIds: [...unverified] };
    }
    return { outcome: preservedExternal ? 'preservedExternal' : 'cleared' };
}

export const UNTRUSTED_WORKSPACE_APPLY_MESSAGE =
    'Proxy settings were not changed because the workspace is untrusted.';
const INVALID_PROXY_URL_APPLY_MESSAGE =
    'Proxy settings were not applied because the proxy URL is invalid.';
const SPLIT_NOT_REPRESENTABLE_SUFFIX = '.splitProxy.notRepresentable';

/**
 * ProxyApplier handles the application and removal of proxy settings
 * across all configuration targets (Git, VSCode, npm).
 * 
 * Requirement 4.1: Unified handling of ConfigManager calls
 * Requirement 4.2: Sequential execution of validation, application, and error aggregation
 * Requirement 4.3: Complete proxy disablement across all managers
 * Requirement 4.4: Error aggregation using ErrorAggregator
 */
export class ProxyApplier {
    constructor(
        private gitManager: GitConfigManager,
        private vscodeManager: VscodeConfigManager,
        private npmManager: NpmConfigManager,
        private validator: ProxyUrlValidator,
        private sanitizer: InputSanitizer,
        private userNotifier: UserNotifier,
        private stateManager?: ProxyStateManager,
        private terminalEnvManager?: TerminalEnvConfigManager,
        private pipManager?: PipConfigManager,
        private ownershipStore?: TargetOwnershipStore,
        private options: ProxyApplierOptions = {}
    ) {}

    private canWriteVSCodeUserSettings(): boolean {
        return this.options.canWriteVSCodeUserSettings?.() ?? true;
    }

    private remoteWindowIssues(): ProxyIssue[] {
        return this.canWriteVSCodeUserSettings() ? [] : [vscodeRemoteNotWritableIssue('apply')];
    }

    private isWorkspaceTrusted(): boolean {
        return vscode.workspace.isTrusted !== false;
    }

    private blockIfUntrustedWorkspace(options?: { silent?: boolean }): boolean {
        if (this.isWorkspaceTrusted()) {
            return false;
        }

        Logger.warn(UNTRUSTED_WORKSPACE_APPLY_MESSAGE);
        if (!options?.silent) {
            this.userNotifier.showWarning(UNTRUSTED_WORKSPACE_APPLY_MESSAGE);
        }
        return true;
    }

    private async recordApplyBlocked(
        enabled: boolean,
        errorAggregator: ErrorAggregator,
        message: string,
        applyBlocked: NonNullable<ProxyState['applyBlocked']>,
        started?: LogicalGeneration
    ): Promise<ProxyConfigResults> {
        errorAggregator.addError(
            applyBlocked === 'untrustedWorkspace' ? 'Workspace trust' : 'Proxy URL',
            message
        );
        const results = this.blockedResults();
        await saveProxyConfigResults(this.stateManager, enabled, results, errorAggregator, started, applyBlocked);
        return results;
    }

    private blockedResults(): ProxyConfigResults {
        return {
            gitSuccess: false,
            vscodeSuccess: false,
            npmSuccess: false,
            pipSuccess: this.pipManager ? false : undefined,
            terminalEnvSuccess: false,
            gitOutcome: 'failed',
            vscodeOutcome: 'failed',
            npmOutcome: 'failed',
            pipOutcome: this.pipManager ? 'failed' : undefined,
            terminalEnvOutcome: 'failed'
        };
    }

    private async withOptionalProgress<T>(
        enabled: boolean,
        options: ProxyApplyOptions | undefined,
        task: (reportStatus?: ProxyConfigStatusReporter) => Promise<T>
    ): Promise<T> {
        if (!options?.showProgress || options.silent) {
            return task();
        }

        const i18n = I18nManager.getInstance();
        return this.userNotifier.showProgressNotification(
            i18n.t(enabled ? 'progress.title.applyingSettings' : 'progress.clearingProxySettings'),
            async progress => task(messageKey => {
                progress.report({ message: i18n.t(messageKey) });
            }),
            false
        );
    }

    private getTargetProgressKey(target: ProxyConfigTarget, enabled: boolean): string {
        switch (target.name) {
            case 'Git configuration':
                return enabled ? 'progress.gitConfigApplying' : 'progress.gitConfigClearing';
            case 'VSCode configuration':
                return enabled ? 'progress.vscodeConfigApplying' : 'progress.vscodeConfigClearing';
            case 'npm configuration':
                return enabled ? 'progress.npmConfigApplying' : 'progress.npmConfigClearing';
            case 'Terminal environment':
                return enabled ? 'progress.terminalEnvApplying' : 'progress.terminalEnvClearing';
            default:
                return enabled ? 'progress.applyingProxySettings' : 'progress.clearingProxySettings';
        }
    }

    private validateProxyUrlForApply(proxyUrl: string): boolean {
        const validationResult = this.validator.validate(proxyUrl);
        if (validationResult.isValid) {
            return true;
        }

        const suggestions = buildProxyValidationSuggestions(validationResult.errors);
        this.userNotifier.showError('error.invalidProxyUrl', suggestions);
        return false;
    }

    private areConfigResultsSuccessful(results: ProxyConfigResults): boolean {
        return results.gitSuccess &&
            results.vscodeSuccess &&
            results.npmSuccess &&
            results.pipSuccess !== false &&
            results.terminalEnvSuccess;
    }

    private notifyApplyResult(
        proxyUrl: string,
        options: ProxyApplyOptions | undefined,
        errorAggregator: ErrorAggregator,
        capabilityIssues: readonly ProxyIssue[] = []
    ): void {
        if (errorAggregator.hasErrors()) {
            showAggregatedErrors(errorAggregator, this.userNotifier);
            return;
        }

        if (!options?.silent) {
            if (!options?.suppressSuccess) {
                showProxyConfigured(proxyUrl, this.sanitizer, this.userNotifier);
            }
            // Only a split the targets cannot store warns; the bypass list is
            // advisory by design (system.bypass.notApplied) and has its own note.
            if (capabilityIssues.some(issue => issue.id.endsWith(SPLIT_NOT_REPRESENTABLE_SUFFIX))) {
                this.userNotifier.showWarning('warning.splitProxyPartial');
            }
        }
    }

    private notifyDisableResult(
        options: ProxyApplyOptions | undefined,
        errorAggregator: ErrorAggregator,
        results: ProxyConfigResults
    ): void {
        const hasErrors = errorAggregator.hasErrors();
        if (hasErrors) {
            showAggregatedErrors(errorAggregator, this.userNotifier);
        }

        // The error toast does not name the values Off kept, so the warning
        // shows next to it; "Proxy disabled" only when nothing was kept unverified.
        const unverifiedTargetIds = results.unverifiedTargetIds ?? [];
        if (options?.silent) {
            return;
        }
        if (unverifiedTargetIds.length > 0) {
            showProxyDisableUnverified(this.userNotifier, unverifiedTargetIds);
        } else if (!hasErrors && !options?.suppressSuccess) {
            showProxyDisabled(this.userNotifier);
        }
    }

    /**
     * Apply proxy settings to all configuration targets
     * 
     * @param proxyUrl - The proxy URL to apply
     * @param enabled - Whether to enable or disable the proxy
     * @param options - Optional flags; set `silent` to suppress success notifications
     *                  (useful for background sync or monitor-driven updates)
     * @returns Promise<boolean> - True if all operations succeeded
     */
    async applyProxy(proxyUrl: string, enabled: boolean, options?: ProxyApplyOptions): Promise<boolean> {
        const result = await this.applyProxyDetailed(proxyUrl, enabled, options);
        return result.success;
    }

    async applyProxyDetailed(
        proxyUrl: string,
        enabled: boolean,
        options?: ProxyApplyOptions,
        basis?: LogicalGeneration
    ): Promise<ProxyApplyDetailedResult> {
        // `basis` is the generation the plan was resolved against; the result
        // commit must land on that state or be discarded, never on a newer
        // desired state another window committed meanwhile (#108). Direct
        // callers without a basis keep the fresh read.
        const applyGeneration = basis ?? (this.stateManager
            ? captureLogicalGeneration(await this.stateManager.getState())
            : undefined);
        const errorAggregator = new ErrorAggregator();

        // Edge Case 1: Handle empty URL as disable proxy (Requirement 4.1)
        if (!proxyUrl || proxyUrl.trim() === '') {
            enabled = false;
        }

        // If disabling, use the dedicated disable function
        if (!enabled) {
            return await this.disableProxyDetailed(options, applyGeneration);
        }

        if (this.blockIfUntrustedWorkspace(options)) {
            const results = await this.recordApplyBlocked(
                true,
                errorAggregator,
                UNTRUSTED_WORKSPACE_APPLY_MESSAGE,
                'untrustedWorkspace',
                applyGeneration
            );
            return this.buildDetailedResult(false, true, proxyUrl, results, errorAggregator);
        }
        
        // The write plan was resolved once upstream (consent and policy judged
        // exactly these URLs). The applier never resolves it again (#108).
        const applyOptions = options ?? {};

        // Requirement 1.1, 1.3, 1.4, 3.1: Validate proxy URL before any configuration
        if (this.isSplitApply(applyOptions)) {
            if (!this.validateProxyUrlForApply(applyOptions.httpUrl!) ||
                !this.validateProxyUrlForApply(applyOptions.httpsUrl!)) {
                const results = await this.recordApplyBlocked(
                    true,
                    errorAggregator,
                    INVALID_PROXY_URL_APPLY_MESSAGE,
                    'invalidProxyUrl',
                    applyGeneration
                );
                return this.buildDetailedResult(false, true, proxyUrl, results, errorAggregator);
            }
        } else if (proxyUrl && !this.validateProxyUrlForApply(proxyUrl)) {
            const results = await this.recordApplyBlocked(
                true,
                errorAggregator,
                INVALID_PROXY_URL_APPLY_MESSAGE,
                'invalidProxyUrl',
                applyGeneration
            );
            return this.buildDetailedResult(false, true, proxyUrl, results, errorAggregator);
        }

        const capabilityIssues = [
            ...(this.isSplitApply(applyOptions)
                ? splitCapabilityIssues({
                    kind: applyOptions.kind,
                    httpUrl: applyOptions.httpUrl,
                    httpsUrl: applyOptions.httpsUrl,
                    bypass: applyOptions.bypass,
                    source: 'apply'
                })
                : applyOptions.bypass
                    ? splitCapabilityIssues({ bypass: applyOptions.bypass, source: 'apply' })
                    : []),
            ...this.remoteWindowIssues()
        ];
        
        const results = await this.withOptionalProgress(
            true,
            options,
            async reportStatus => this.updateTargets(
                this.getApplyTargets(),
                true,
                proxyUrl,
                errorAggregator,
                reportStatus,
                applyOptions
            )
        );

        // Track configuration state if stateManager is provided
        const committedRevision = await saveProxyConfigResults(this.stateManager, true, results, errorAggregator, applyGeneration);

        const success = this.areConfigResultsSuccessful(results);
        
        // Requirement 2.5: Use ErrorAggregator to display all errors together
        this.notifyApplyResult(proxyUrl, options, errorAggregator, capabilityIssues);

        return {
            ...this.buildDetailedResult(success, true, proxyUrl, results, errorAggregator, capabilityIssues),
            committedRevision
        };
    }

    /**
     * Disable proxy settings across all configuration targets
     * Requirement 2.5: Use ErrorAggregator and UserNotifier for comprehensive error handling
     * 
     * @param options - Optional flags; set `silent` to suppress success notifications
     * @returns Promise<boolean> - True if all operations succeeded
     */
    async disableProxy(options?: ProxyApplyOptions): Promise<boolean> {
        const result = await this.disableProxyDetailed(options);
        return result.success;
    }

    async disableProxyDetailed(options?: ProxyApplyOptions, basis?: LogicalGeneration): Promise<ProxyApplyDetailedResult> {
        const applyGeneration = basis ?? (this.stateManager
            ? captureLogicalGeneration(await this.stateManager.getState())
            : undefined);
        const errorAggregator = new ErrorAggregator();

        if (this.blockIfUntrustedWorkspace(options)) {
            const results = await this.recordApplyBlocked(
                false,
                errorAggregator,
                UNTRUSTED_WORKSPACE_APPLY_MESSAGE,
                'untrustedWorkspace',
                applyGeneration
            );
            return this.buildDetailedResult(false, false, '', results, errorAggregator);
        }
        
        const results = await this.withOptionalProgress(
            false,
            options,
            async reportStatus => this.updateTargets(
                this.getDisableTargets(),
                false,
                '',
                errorAggregator,
                reportStatus
            )
        );

        // Track configuration state if stateManager is provided
        const committedRevision = await saveProxyConfigResults(this.stateManager, false, results, errorAggregator, applyGeneration);

        const success = this.areConfigResultsSuccessful(results);
        
        // Use ErrorAggregator for any failures and UserNotifier for feedback
        this.notifyDisableResult(options, errorAggregator, results);

        return {
            ...this.buildDetailedResult(success, false, '', results, errorAggregator, this.remoteWindowIssues()),
            committedRevision
        };
    }

    private emptyResults(): ProxyConfigResults {
        return {
            gitSuccess: false,
            vscodeSuccess: false,
            npmSuccess: false,
            pipSuccess: this.pipManager ? false : undefined,
            terminalEnvSuccess: false
        };
    }

    private buildDetailedResult(
        success: boolean,
        enabled: boolean,
        proxyUrl: string,
        results: ProxyConfigResults,
        errorAggregator: ErrorAggregator,
        issues: readonly ProxyIssue[] = []
    ): ProxyApplyDetailedResult {
        return {
            success,
            enabled,
            proxyUrl: this.sanitizer.maskPassword(proxyUrl),
            results,
            errors: errorAggregator.getErrors().map(error => ({
                target: error.operation,
                message: this.sanitizer.maskPassword(error.error),
                errorType: error.errorType
            })),
            issues: issues.length > 0 ? [...issues] : undefined
        };
    }

    private isSplitApply(options?: ProxyApplyOptions): boolean {
        return isPerSchemeProxy(options?.kind, options?.httpUrl, options?.httpsUrl);
    }

    private async updateTargets(
        targets: ProxyConfigTarget[],
        enabled: boolean,
        proxyUrl: string,
        errorAggregator: ErrorAggregator,
        reportStatus?: ProxyConfigStatusReporter,
        applyOptions?: ProxyApplyOptions
    ): Promise<ProxyConfigResults> {
        const results: ProxyConfigResults = {
            gitSuccess: false,
            vscodeSuccess: false,
            npmSuccess: false,
            pipSuccess: this.pipManager ? false : undefined,
            terminalEnvSuccess: true
        };

        // The plan is a fixed list: one writer per Git, VS Code, npm, pip and
        // terminal. Each still performs its own inspect/write/verify in order.
        // Ownership mutations are serialized by TargetOwnershipStore.
        const targetErrors = targets.map(() => new ErrorAggregator());
        const ownership = this.ownershipStore && ownershipForApply(this.ownershipStore);
        const pending = new Map<ProxyConfigTarget, string>();
        const updates = await Promise.allSettled(targets.map(async (target, index) => {
            const onStatus = reportStatus && ((key: string) => {
                pending.set(target, key);
                reportStatus(key);
            });
            try {
                onStatus?.(this.getTargetProgressKey(target, enabled));
                return await this.updateTarget(
                    target, enabled, proxyUrl, targetErrors[index], onStatus, applyOptions, ownership
                );
            } finally {
                // Once a fast writer finishes, only show a still-active writer.
                pending.delete(target);
                const next = pending.values().next();
                if (!next.done) {
                    reportStatus?.(next.value);
                }
            }
        }));

        // Do not publish a partial result or release the apply lock while any
        // writer is still active. Merge errors in plan order, even if the
        // ownership store rejected after a successful external write.
        for (const [index, target] of targets.entries()) {
            const update = updates[index];
            const targetResult: ProxyConfigTargetUpdateResult = update.status === 'fulfilled'
                ? update.value
                : { success: false, outcome: 'failed' };
            if (update.status === 'rejected') {
                const error = update.reason;
                targetErrors[index].addError(target.name, error instanceof Error ? error.message : 'Unknown error');
            }
            for (const error of targetErrors[index].getErrors()) {
                errorAggregator.addError(error.operation, error.error, error.errorType);
            }
            const success = targetResult.success;
            if (targetResult.unverifiedTargetIds?.length) {
                results.unverifiedTargetIds = [
                    ...(results.unverifiedTargetIds ?? []),
                    ...targetResult.unverifiedTargetIds
                ];
            }
            switch (target.name) {
                case 'Git configuration':
                    results.gitSuccess = success;
                    results.gitOutcome = targetResult.outcome;
                    break;
                case 'VSCode configuration':
                    results.vscodeSuccess = success;
                    results.vscodeOutcome = targetResult.outcome;
                    break;
                case 'npm configuration':
                    results.npmSuccess = success;
                    results.npmOutcome = targetResult.outcome;
                    break;
                case 'pip configuration':
                    results.pipSuccess = success;
                    results.pipOutcome = targetResult.outcome;
                    break;
                case 'Terminal environment':
                    results.terminalEnvSuccess = success;
                    results.terminalEnvOutcome = targetResult.outcome;
                    break;
                default:
                    break;
            }
        }

        return results;
    }

    private async updateTarget(
        target: ProxyConfigTarget,
        enabled: boolean,
        proxyUrl: string,
        errorAggregator: ErrorAggregator,
        reportStatus?: ProxyConfigStatusReporter,
        applyOptions?: ProxyApplyOptions,
        ownership?: ApplyOwnership
    ): Promise<ProxyConfigTargetUpdateResult> {
        const options = { onStatus: reportStatus };
        // Before the ownership dispatch, so a skipped target is neither read nor
        // recorded in the store (#108).
        if (target.name === 'VSCode configuration' && !this.canWriteVSCodeUserSettings()) {
            return { success: true, outcome: 'skippedUnavailable' };
        }
        if (!enabled && ownership && target.ownership) {
            return this.disableOwnedTarget(ownership, target, errorAggregator, options);
        }

        const splitTarget = enabled ? this.splitAwareTarget(target, applyOptions) : target;
        const result = await updateProxyConfigTargetDetailed(
            splitTarget,
            enabled,
            proxyUrl,
            errorAggregator,
            options
        );
        if (enabled && ownership && target.ownership) {
            if (result.outcome === 'configured') {
                if (target.name === 'npm configuration' && this.isSplitApply(applyOptions)) {
                    await this.markSplitNpmOwned(ownership, applyOptions!.httpUrl!, applyOptions!.httpsUrl!);
                } else {
                    await this.markTargetOwned(ownership, target, proxyUrl);
                }
            } else if (result.residualKeys && result.residualKeys.length > 0) {
                await this.markResidualOwned(ownership, target, proxyUrl, result.residualKeys);
            }
        }
        return result;
    }

    private splitAwareTarget(target: ProxyConfigTarget, applyOptions?: ProxyApplyOptions): ProxyConfigTarget {
        if (!this.isSplitApply(applyOptions)) {
            return target;
        }

        if (target.name === 'npm configuration') {
            return {
                ...target,
                manager: {
                    setProxy: () => this.npmManager.setProxyKeys({
                        proxy: applyOptions!.httpUrl!,
                        'https-proxy': applyOptions!.httpsUrl!
                    }),
                    unsetProxy: options => target.manager.unsetProxy(options)
                }
            };
        }

        if (target.name === 'Terminal environment' && this.terminalEnvManager) {
            return {
                ...target,
                manager: {
                    setProxy: () => this.terminalEnvManager!.setProxyByScheme(
                        applyOptions!.httpUrl!,
                        applyOptions!.httpsUrl!
                    ),
                    unsetProxy: options => target.manager.unsetProxy(options)
                }
            };
        }

        return target;
    }

    private async markSplitNpmOwned(store: ApplyOwnership, httpUrl: string, httpsUrl: string): Promise<void> {
        const httpPublic = removeProxyCredentials(httpUrl) || httpUrl;
        const httpsPublic = removeProxyCredentials(httpsUrl) || httpsUrl;
        await store.bootstrapFromSnapshot(httpPublic, [{
            targetId: 'npm.user.proxy',
            targetHost: 'workspaceHost',
            value: httpPublic
        }], httpUrl);
        await store.bootstrapFromSnapshot(httpsPublic, [{
            targetId: 'npm.user.https-proxy',
            targetHost: 'workspaceHost',
            value: httpsPublic
        }], httpsUrl);
    }

    private async markTargetOwned(store: ApplyOwnership, target: ProxyConfigTarget, proxyUrl: string): Promise<void> {
        const publicUrl = removeProxyCredentials(proxyUrl) || proxyUrl;
        const applyIds = new Set(
            target.ownership!.applyTargetIds ?? target.ownership!.targets.map(entry => entry.targetId)
        );
        await store.bootstrapFromSnapshot(
            publicUrl,
            target.ownership!.targets
                .filter(entry => applyIds.has(entry.targetId))
                .map(entry => ({
                    targetId: entry.targetId,
                    targetHost: entry.targetHost,
                    value: publicUrl
                })),
            proxyUrl
        );
    }

    private residualTargetMatches(targetId: string, residualKeys: readonly string[]): boolean {
        return residualKeys.some(key => targetId.endsWith(`.${key}`));
    }

    private async markResidualOwned(
        store: ApplyOwnership,
        target: ProxyConfigTarget,
        proxyUrl: string,
        residualKeys: readonly string[]
    ): Promise<void> {
        const publicUrl = removeProxyCredentials(proxyUrl) || proxyUrl;
        let inspection: ProxyOwnershipInspection;
        try {
            inspection = await target.ownership!.inspect();
        } catch {
            Logger.warn(`${target.name} residual ownership skipped: inspect failed after partial write`);
            return;
        }
        if (inspection.status !== 'available' || !inspection.observations) {
            Logger.warn(`${target.name} residual ownership skipped: ${inspection.error || 'inspect unavailable'}`);
            return;
        }

        const snapshots = inspection.observations
            .filter(observation => this.residualTargetMatches(observation.targetId, residualKeys))
            .filter(observation => observation.value === proxyUrl || observation.value === publicUrl)
            .map(observation => {
                const host = target.ownership!.targets.find(entry => entry.targetId === observation.targetId)?.targetHost
                    ?? 'workspaceHost';
                return {
                    targetId: observation.targetId,
                    targetHost: host,
                    value: publicUrl
                };
            });

        if (snapshots.length === 0) {
            return;
        }

        await store.bootstrapFromSnapshot(publicUrl, snapshots, proxyUrl);
        Logger.warn(`${target.name} recorded ownership for residual keys: ${residualKeys.join(', ')}`);
    }

    private async disableOwnedTarget(
        store: ApplyOwnership,
        target: ProxyConfigTarget,
        errorAggregator: ErrorAggregator,
        options: { onStatus?: ProxyConfigStatusReporter }
    ): Promise<ProxyConfigTargetUpdateResult> {
        let inspection: ProxyOwnershipInspection;
        try {
            inspection = await target.ownership!.inspect();
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            errorAggregator.addError(target.name, message);
            return { success: false, outcome: 'failed' };
        }

        if (inspection.status === 'unavailable') {
            Logger.info(`${target.name} cleanup skipped:`, inspection.error);
            return { success: true, outcome: 'skippedUnavailable', errorType: inspection.errorType };
        }
        if (inspection.status === 'error') {
            errorAggregator.addError(target.name, inspection.error || `Failed to inspect ${target.name}`, inspection.errorType);
            return { success: false, outcome: 'failed', errorType: inspection.errorType };
        }

        // Re-inspect + value-aware unset close the check-then-key-unset window.
        // Locks cannot serialize `git config` / `npm config` / settings.json
        // writers outside this process.
        const firstPass = await this.classifyOwnedObservations(store, target.name, inspection.observations ?? []);
        const unverified = new Set(firstPass.unverified);
        if (firstPass.owned.length === 0) {
            return {
                success: true,
                ...keptOutcome(firstPass.preservedExternal || inspection.externalValueLoaded === true, unverified)
            };
        }

        let confirmation: ProxyOwnershipInspection;
        try {
            confirmation = await target.ownership!.inspect();
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            errorAggregator.addError(target.name, message);
            return { success: false, outcome: 'failed' };
        }
        if (confirmation.status === 'unavailable') {
            Logger.info(`${target.name} cleanup skipped:`, confirmation.error);
            return { success: true, outcome: 'skippedUnavailable', errorType: confirmation.errorType };
        }
        if (confirmation.status === 'error') {
            errorAggregator.addError(
                target.name,
                confirmation.error || `Failed to re-inspect ${target.name}`,
                confirmation.errorType
            );
            return { success: false, outcome: 'failed', errorType: confirmation.errorType };
        }

        const confirmed = await this.classifyOwnedObservations(store, target.name, confirmation.observations ?? []);
        confirmed.unverified.forEach(targetId => unverified.add(targetId));
        const preservedExternal = firstPass.preservedExternal || confirmed.preservedExternal ||
            inspection.externalValueLoaded === true || confirmation.externalValueLoaded === true;
        if (confirmed.owned.length === 0) {
            return {
                success: true,
                ...keptOutcome(preservedExternal, unverified)
            };
        }

        try {
            const result = await target.ownership!.unsetTargets(confirmed.owned, options);
            if (!result.success) {
                errorAggregator.addError(target.name, result.error || `Failed to clear ${target.name}`, result.errorType);
                return { success: false, outcome: 'failed', errorType: result.errorType };
            }

            let after: ProxyOwnershipInspection;
            try {
                after = await target.ownership!.inspect();
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                errorAggregator.addError(target.name, message);
                return { success: false, outcome: 'failed' };
            }
            if (after.status === 'error') {
                errorAggregator.addError(
                    target.name,
                    after.error || `Failed to verify ${target.name} after unset`,
                    after.errorType
                );
                return { success: false, outcome: 'failed', errorType: after.errorType };
            }

            let stillPreserved = preservedExternal || (result.preservedKeys?.length ?? 0) > 0 ||
                after.externalValueLoaded === true;
            if (after.status === 'available') {
                const afterPass = await this.classifyOwnedObservations(
                    store,
                    target.name,
                    after.observations ?? [],
                    { logPreserve: false }
                );
                if (afterPass.owned.length > 0) {
                    errorAggregator.addError(target.name, `Owned ${target.name} value remained after unset`);
                    return { success: false, outcome: 'failed' };
                }
                stillPreserved = stillPreserved || afterPass.preservedExternal;
                afterPass.unverified.forEach(targetId => unverified.add(targetId));
                for (const request of confirmed.owned) {
                    const remaining = after.observations?.find(observation => observation.targetId === request.targetId);
                    if (!remaining?.value) {
                        await store.remove(request.targetId);
                    }
                }
            }

            return {
                success: true,
                ...keptOutcome(stillPreserved, unverified)
            };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            errorAggregator.addError(target.name, message);
            return { success: false, outcome: 'failed' };
        }
    }

    private async classifyOwnedObservations(
        store: ApplyOwnership,
        targetName: string,
        observations: readonly ProxyOwnershipObservation[],
        options: { logPreserve?: boolean } = {}
    ): Promise<{ owned: OwnedTargetUnsetRequest[]; preservedExternal: boolean; unverified: string[] }> {
        const owned: OwnedTargetUnsetRequest[] = [];
        const unverified: string[] = [];
        let preservedExternal = false;
        const logPreserve = options.logPreserve !== false;
        for (const observation of observations) {
            if (!observation.value) {
                // An absent value is converged. Drop stale ownership so a future
                // external value equal to an old proxy cannot be deleted by mistake.
                await store.remove(observation.targetId);
                continue;
            }

            const verdict = await store.inspectOwnership(
                observation.targetId,
                observation.value,
                hasProxyCredentials(observation.value)
            );
            if (verdict === 'owned') {
                owned.push({ targetId: observation.targetId, expectedValue: observation.value });
                continue;
            }
            if (verdict === 'unverifiable') {
                unverified.push(observation.targetId);
            } else {
                preservedExternal = true;
            }
            if (logPreserve) {
                Logger.info(`${targetName} value preserved because ownership ${verdict === 'unverifiable' ? 'could not be verified' : 'did not match'}: ${observation.targetId}`);
            }
        }
        return { owned, preservedExternal, unverified };
    }

    private getApplyTargets(): ProxyConfigTarget[] {
        const targets: ProxyConfigTarget[] = [
            this.vscodeTarget(),
            this.gitTarget(),
            this.npmTarget()
        ];

        if (this.pipManager) {
            targets.push(this.pipTarget());
        }

        if (this.terminalEnvManager) {
            targets.push({ name: 'Terminal environment', manager: this.terminalEnvManager });
        }

        return targets;
    }

    private getDisableTargets(): ProxyConfigTarget[] {
        const targets: ProxyConfigTarget[] = [
            this.gitTarget(),
            this.vscodeTarget(),
            this.npmTarget()
        ];

        if (this.pipManager) {
            targets.push(this.pipTarget());
        }

        if (this.terminalEnvManager) {
            targets.push({ name: 'Terminal environment', manager: this.terminalEnvManager });
        }

        return targets;
    }

    private gitTarget(): ProxyConfigTarget {
        const ids: Record<GitProxyKey, string> = {
            'http.proxy': 'git.global.http.proxy',
            'https.proxy': 'git.global.https.proxy'
        };
        return {
            name: 'Git configuration',
            manager: this.gitManager,
            ownership: {
                targets: Object.values(ids).map(targetId => ({ targetId, targetHost: 'workspaceHost' })),
                applyTargetIds: [ids['http.proxy']],
                inspect: async () => {
                    const result = await this.gitManager.inspectProxy();
                    const keys = Object.keys(ids) as GitProxyKey[];
                    return {
                        status: result.status,
                        error: result.error,
                        errorType: result.errorType,
                        observations: result.values || result.allValues
                            ? keys.flatMap(key => {
                                const listed = result.allValues?.[key];
                                if (listed && listed.length > 0) {
                                    return listed.map(value => ({ targetId: ids[key], value }));
                                }
                                return [{ targetId: ids[key], value: result.values?.[key] ?? null }];
                            })
                            : undefined
                    };
                },
                unsetTargets: (owned, options) => {
                    const exactValues: Partial<Record<GitProxyKey, string[]>> = {};
                    const expectedValues: Partial<Record<GitProxyKey, string>> = {};
                    for (const request of owned) {
                        const key = (Object.keys(ids) as GitProxyKey[]).find(candidate => ids[candidate] === request.targetId);
                        if (!key) {
                            continue;
                        }
                        exactValues[key] = [...(exactValues[key] ?? []), request.expectedValue];
                        expectedValues[key] = request.expectedValue;
                    }
                    return this.gitManager.unsetProxyKeys(
                        (Object.keys(ids) as GitProxyKey[]).filter(key => key in expectedValues),
                        {
                            onStatus: options?.onStatus,
                            exactValues: Object.keys(exactValues).length > 0 ? exactValues : undefined,
                            expectedValues
                        }
                    );
                }
            }
        };
    }

    private npmTarget(): ProxyConfigTarget {
        const ids: Record<NpmProxyKey, string> = {
            proxy: 'npm.user.proxy',
            'https-proxy': 'npm.user.https-proxy'
        };
        return {
            name: 'npm configuration',
            manager: this.npmManager,
            ownership: {
                targets: Object.values(ids).map(targetId => ({ targetId, targetHost: 'workspaceHost' })),
                inspect: async () => {
                    // The user config file decides ownership; a value npm loads
                    // from another layer is reported as external, never removed.
                    const result = await this.npmManager.inspectOwnedProxy();
                    return {
                        status: result.status,
                        error: result.error,
                        errorType: result.errorType,
                        externalValueLoaded: result.externalValueLoaded,
                        observations: result.values
                            ? (Object.keys(ids) as NpmProxyKey[]).map(key => ({ targetId: ids[key], value: result.values![key] }))
                            : undefined
                    };
                },
                unsetTargets: owned => {
                    const expectedValues: Partial<Record<NpmProxyKey, string>> = {};
                    for (const request of owned) {
                        const key = (Object.keys(ids) as NpmProxyKey[]).find(candidate => ids[candidate] === request.targetId);
                        if (key) {
                            expectedValues[key] = request.expectedValue;
                        }
                    }
                    return this.npmManager.unsetProxyKeys(
                        (Object.keys(ids) as NpmProxyKey[]).filter(key => key in expectedValues),
                        expectedValues
                    );
                }
            }
        };
    }

    private vscodeTarget(): ProxyConfigTarget {
        const targetId = 'vscode.http.proxy';
        return {
            name: 'VSCode configuration',
            manager: this.vscodeManager,
            ownership: {
                targets: [{ targetId, targetHost: 'workspaceHost' }],
                inspect: async () => {
                    const result = await this.vscodeManager.inspectProxy();
                    return {
                        status: result.status,
                        error: result.error,
                        errorType: result.errorType,
                        observations: result.values ? [{ targetId, value: result.values.proxy }] : undefined
                    };
                },
                unsetTargets: owned => this.vscodeManager.unsetProxy({ expectedValue: owned[0]?.expectedValue })
            }
        };
    }

    private pipTarget(): ProxyConfigTarget {
        const targetId = 'pip.user.global.proxy';
        return {
            name: 'pip configuration',
            manager: this.pipManager!,
            ownership: {
                targets: [{ targetId, targetHost: 'workspaceHost' }],
                inspect: async () => {
                    const result = await this.pipManager!.inspectProxy();
                    return {
                        status: result.status,
                        error: result.error,
                        errorType: result.errorType,
                        observations: result.values ? [{ targetId, value: result.values.proxy }] : undefined
                    };
                },
                unsetTargets: owned => this.pipManager!.unsetProxy({ expectedValue: owned[0]?.expectedValue })
            }
        };
    }
}
