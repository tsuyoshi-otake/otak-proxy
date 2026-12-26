import * as vscode from 'vscode';
import { ProxyState } from '../core/types';
import { getHighestPriorityIssue, type ProxyIssue } from '../core/v3Types';
import { ProxyRuntimeDiagnostics, type ProxyDiagnosticReport } from '../diagnostics/ProxyRuntimeDiagnostics';
import type { RemediationOutcome } from '../remediation/RemediationOutcome';
import { ProxySecretRedactor } from '../security/ProxySecretRedactor';
import { proxyTargetLabel } from '../core/ProxyTargetLabels';
import { I18nManager } from '../i18n/I18nManager';
import { Logger } from '../utils/Logger';

let diagnosticsChannel: vscode.LogOutputChannel | undefined;

function getDiagnosticsChannel(): vscode.LogOutputChannel {
    if (!diagnosticsChannel) {
        diagnosticsChannel = vscode.window.createOutputChannel('Otak Proxy Diagnostics', { log: true });
    }
    return diagnosticsChannel;
}

function issueReasonKey(issue: ProxyIssue): string | undefined {
    if (issue.id.endsWith('.managedProxyResidual')) {
        return 'diagnose.reason.managedProxyResidual';
    }
    if (issue.id.endsWith('.managedProxyMismatch')) {
        return 'diagnose.reason.managedProxyMismatch';
    }
    switch (issue.id) {
        case 'proxy.localCredential.unresolved':
            return 'diagnose.reason.localCredentialUnresolved';
        case 'apply.blocked.untrustedWorkspace':
            return 'diagnose.reason.applyBlockedUntrustedWorkspace';
        case 'apply.blocked.invalidProxyUrl':
            return 'diagnose.reason.applyBlockedInvalidProxyUrl';
        case 'apply.blocked.credentialConsent':
            return 'diagnose.reason.applyBlockedCredentialConsent';
        case 'apply.blocked.applyFailed':
            return 'diagnose.reason.applyBlockedApplyFailed';
        case 'vscode.remoteExtensionHost.notWritable':
            return 'diagnose.reason.vscodeRemoteNotWritable';
        case 'diagnostics.childProcess.unavailable':
            return 'diagnose.reason.childProcessUnavailable';
        case 'windows.diagnostics.unavailable':
            return 'diagnose.reason.windowsUnavailable';
        case 'windows.winhttp.parseUnavailable':
            return 'diagnose.reason.winhttpParseUnavailable';
        case 'windows.winhttp.unavailable':
            return 'diagnose.reason.winhttpUnavailable';
        case 'windows.winhttp.mismatch':
            return 'diagnose.reason.winhttpMismatch';
        case 'windows.winhttp.residual':
            return 'diagnose.reason.winhttpResidual';
        case 'windows.wininet.pac':
            return 'diagnose.reason.wininetPac';
        case 'windows.wininet.wpad':
            return 'diagnose.reason.wininetWpad';
        case 'linux.gnome.auto':
            return 'diagnose.reason.gnomeAuto';
        case 'macos.autoproxy.pac':
            return 'diagnose.reason.macosPac';
        case 'git.readUnavailable':
            return 'diagnose.reason.gitReadUnavailable';
        case 'npm.readUnavailable':
            return 'diagnose.reason.npmReadUnavailable';
        case 'vscode.proxySupport.off':
            return 'diagnose.reason.proxySupportOff';
        case 'vscode.launch.proxyFlags':
            return 'diagnose.reason.launchProxyFlags';
        case 'terminal.inheritedProxyEnv':
            return 'diagnose.reason.inheritedProxyEnv';
        case 'terminal.existingTerminals':
            return 'diagnose.reason.existingTerminals';
        case 'git.legacyHttpsProxy':
            return 'diagnose.reason.legacyHttpsProxy';
        case 'git.effectiveOverride':
            return 'diagnose.reason.effectiveOverride';
        case 'npm.noproxy':
            return 'diagnose.reason.npmNoproxy';
        case 'git.splitProxy.notRepresentable':
            return 'diagnose.reason.gitSplitLossy';
        case 'vscode.splitProxy.notRepresentable':
            return 'diagnose.reason.vscodeSplitLossy';
        case 'pip.splitProxy.notRepresentable':
            return 'diagnose.reason.pipSplitLossy';
        case 'system.bypass.notApplied':
            return 'diagnose.reason.bypassNotApplied';
        default:
            return undefined;
    }
}

function issueReason(issue: ProxyIssue): string {
    const key = issueReasonKey(issue);
    return key ? I18nManager.getInstance().t(key) : issue.id;
}

function isExistingTerminalAdvisory(issue: ProxyIssue): boolean {
    return issue.id === 'terminal.existingTerminals' &&
        issue.category === 'needsNewTerminal' &&
        issue.impact === 'advisoryResidualRisk';
}

function notificationIssues(report: Pick<ProxyDiagnosticReport, 'issueCount' | 'issues'>): ProxyIssue[] {
    if (report.issueCount === 0) {
        return [];
    }
    return report.issues.filter(issue => !isExistingTerminalAdvisory(issue));
}

export function shouldShowDiagnosticsNotification(report: Pick<ProxyDiagnosticReport, 'issueCount' | 'issues'>): boolean {
    return report.issueCount === 0 || notificationIssues(report).length > 0;
}

export function formatDiagnosticsNotification(report: Pick<ProxyDiagnosticReport, 'issueCount' | 'issues'>): string {
    const i18n = I18nManager.getInstance();
    const issues = notificationIssues(report);
    if (report.issueCount === 0 || issues.length === 0) {
        return i18n.t('diagnose.noIssues');
    }

    const issueCount = issues.length;
    const issuesLabel = issueCount === 1
        ? i18n.t('diagnose.issueCountOne')
        : i18n.t('diagnose.issueCountMany', { count: String(issueCount) });
    const primaryIssue = getHighestPriorityIssue(issues) ?? issues[0];
    if (!primaryIssue) {
        return i18n.t('diagnose.summaryNoPrimary', { issues: issuesLabel });
    }

    const extraCount = Math.max(0, issueCount - 1);
    const extra = extraCount > 0 ? i18n.t('diagnose.extraMore', { count: String(extraCount) }) : '';
    return i18n.t('diagnose.summary', {
        issues: issuesLabel,
        label: proxyTargetLabel(primaryIssue.targetId),
        reason: issueReason(primaryIssue),
        extra
    });
}

/**
 * What the diagnostics channel prints: this run's observation plus the terminal
 * record of the last apply in this window, so a reader can see both that a
 * blocker remains and where automatic remediation stopped (#78). `null` means
 * no apply has finished in this window since activation.
 */
export function buildDiagnosticsOutput(
    report: ProxyDiagnosticReport,
    lastRemediation: RemediationOutcome | undefined
): ProxyDiagnosticReport & { lastRemediation: RemediationOutcome | null } {
    return { ...report, lastRemediation: lastRemediation ?? null };
}

export async function executeDiagnoseProxy(
    context: vscode.ExtensionContext,
    getProxyState: () => Promise<ProxyState>,
    getLastRemediation: () => RemediationOutcome | undefined = () => undefined
): Promise<void> {
    const i18n = I18nManager.getInstance();
    const redactor = new ProxySecretRedactor();
    try {
        const diagnostics = new ProxyRuntimeDiagnostics(context, getProxyState);
        // A user-invoked diagnosis should read fresh state, not a slow-diagnostics
        // cache entry up to slowDiagnosticsTtlMs (default 5 min) old (#16).
        const report = await diagnostics.run({ bypassSlowCache: true });
        const channel = getDiagnosticsChannel();
        channel.info(i18n.t('diagnose.generatedAt', { timestamp: String(report.generatedAt) }));
        channel.info(JSON.stringify(redactor.redactValue(buildDiagnosticsOutput(report, getLastRemediation())), null, 2));
        channel.show();
        if (shouldShowDiagnosticsNotification(report)) {
            void vscode.window.showInformationMessage(
                formatDiagnosticsNotification(report),
                i18n.t('action.ok')
            );
        }
    } catch (error) {
        const message = redactor.redactString(error instanceof Error ? error.message : String(error));
        Logger.error('Proxy diagnostics failed:', message);
        void vscode.window.showErrorMessage(i18n.t('diagnose.failed', { message }));
    }
}
