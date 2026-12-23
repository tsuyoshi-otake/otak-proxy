import * as vscode from 'vscode';
import { ProxyActivity, ProxyMode, ProxyState, ProxyTestResult } from '../core/types';
import { I18nManager } from '../i18n/I18nManager';
import { InputSanitizer } from '../validation/InputSanitizer';
import { Logger } from '../utils/Logger';
import type { LastCheckInfo, MonitorState } from './StatusBarManager';
import { getUrlDisplay, getOnOffLabel } from './StatusBarDisplay';

export interface StatusBarTooltipOptions {
    state: Pick<ProxyState, 'mode' | 'manualProxyUrl' | 'autoProxyUrl' | 'usingFallbackProxy' |
        'autoModeOff' | 'targetOutcomes' | 'lastTestTimestamp'> & {
        lastTestResult?: Pick<ProxyTestResult, 'success' | 'failureKind' | 'timestamp'>;
    };
    activity?: ProxyActivity;
    statusText: string;
    monitorState: MonitorState | null;
    lastCheck: LastCheckInfo | null;
    i18n: I18nManager;
    sanitizer: InputSanitizer;
    registeredCommands: readonly string[];
    showUrl: boolean;
}

export function buildStatusBarTooltip(options: StatusBarTooltipOptions): vscode.MarkdownString {
    const tooltip = new vscode.MarkdownString();
    tooltip.isTrusted = true;
    tooltip.supportThemeIcons = true;

    tooltip.appendMarkdown(`**${options.i18n.t('statusbar.tooltip.title')}**\n\n`);
    if (!options.activity) {
        appendKeyValue(tooltip, options.i18n.t('statusbar.tooltip.currentMode'), getOnOffLabel(options.state.mode, options.i18n));
    }
    appendKeyValue(tooltip, options.i18n.t('statusbar.tooltip.status'), options.statusText);

    appendConnectionInfo(tooltip, options);
    appendTargetOutcomes(tooltip, options);
    appendAutoCheckInfo(tooltip, options);
    appendMonitoringInfo(tooltip, options);
    appendProxyUrls(tooltip, options);

    tooltip.appendMarkdown(`---\n\n`);
    appendCommandLinks(tooltip, options);

    return tooltip;
}

function testResultLabel(test: NonNullable<StatusBarTooltipOptions['state']['lastTestResult']>): string {
    if (test.success) {
        return 'statusbar.tooltip.passed';
    }
    switch (test.failureKind) {
        case 'endpointUnreachable': return 'statusbar.tooltip.unreachable';
        case 'authRequired': return 'statusbar.tooltip.authRequired';
        case 'timeout': return 'statusbar.tooltip.timeout';
        case 'dns': return 'statusbar.tooltip.dns';
        default: return 'statusbar.tooltip.failed';
    }
}

function appendConnectionInfo(tooltip: vscode.MarkdownString, options: StatusBarTooltipOptions): void {
    const { state, activity, monitorState, i18n } = options;
    const test = state.lastTestResult;
    if (test) {
        const timestamp = test.timestamp ?? state.lastTestTimestamp;
        const time = timestamp ? ` · ${new Date(timestamp).toLocaleTimeString()}` : '';
        appendKeyValue(tooltip, i18n.t('statusbar.tooltip.lastTest'), i18n.t(testResultLabel(test)) + time);
    }
    // An active manual fallback is not tested periodically. The monitor can
    // still report an estimate from the previous waiting state during recovery.
    const periodic = !activity && state.mode === ProxyMode.Auto && monitorState?.isActive &&
        (!state.usingFallbackProxy || state.autoModeOff);
    const next = activity?.kind === 'retrying' ? activity.retryAt :
        periodic ? monitorState.nextConnectionTestAt : undefined;
    if (next && next > Date.now()) {
        appendKeyValue(tooltip, i18n.t('statusbar.tooltip.nextTest'), new Date(next).toLocaleTimeString());
    }
}

function appendTargetOutcomes(tooltip: vscode.MarkdownString, options: StatusBarTooltipOptions): void {
    const { state, i18n } = options;
    const labels = {
        vscode: 'VS Code', git: 'Git', npm: 'npm', pip: 'pip',
        terminalEnv: i18n.t('statusbar.tooltip.terminal')
    };
    const groups = new Map<string, string[]>();
    for (const key of Object.keys(labels) as (keyof typeof labels)[]) {
        const outcome = state.targetOutcomes?.[key];
        if (outcome) {
            const label = outcome === 'failed' ? 'statusbar.tooltip.failed' : `statusbar.target.${outcome}`;
            const group = groups.get(label) ?? [];
            group.push(labels[key]);
            groups.set(label, group);
        }
    }
    if (groups.size) {
        const targets = Array.from(groups, ([label, tools]) => `${i18n.t(label)} · ${tools.join(', ')}`);
        appendKeyValue(tooltip, i18n.t('statusbar.tooltip.targets'), targets.join('\n'));
    }
}

function appendKeyValue(tooltip: vscode.MarkdownString, label: string, value: unknown): void {
    tooltip.appendMarkdown(`**${label}:** `);
    tooltip.appendText(String(value));
    tooltip.appendMarkdown('\n\n');
}

function appendAutoCheckInfo(tooltip: vscode.MarkdownString, options: StatusBarTooltipOptions): void {
    const { state, lastCheck, i18n } = options;

    if (state.mode !== ProxyMode.Auto || !lastCheck) {
        return;
    }

    const lastCheckTime = new Date(lastCheck.timestamp).toLocaleTimeString();
    appendKeyValue(tooltip, i18n.t('statusbar.tooltip.lastCheck'), lastCheckTime);

    if (lastCheck.source) {
        appendKeyValue(tooltip, i18n.t('statusbar.tooltip.detectionSource'), lastCheck.source);
    }

    if (!lastCheck.success && lastCheck.error) {
        tooltip.appendMarkdown(`**${i18n.t('statusbar.tooltip.lastError')}:** $(warning) `);
        tooltip.appendText(lastCheck.error);
        tooltip.appendMarkdown('\n\n');
    }
}

function appendMonitoringInfo(tooltip: vscode.MarkdownString, options: StatusBarTooltipOptions): void {
    const { state, monitorState, i18n } = options;

    if (state.mode === ProxyMode.Auto && monitorState && monitorState.consecutiveFailures > 0) {
        tooltip.appendMarkdown(`**${i18n.t('statusbar.tooltip.consecutiveFailures')}:** $(warning) ${monitorState.consecutiveFailures}\n\n`);
    }
}

function appendProxyUrls(tooltip: vscode.MarkdownString, options: StatusBarTooltipOptions): void {
    const { state, showUrl, i18n, sanitizer } = options;

    if (state.manualProxyUrl) {
        appendKeyValue(
            tooltip,
            i18n.t('statusbar.tooltip.manualProxy'),
            getUrlDisplay(state.manualProxyUrl, showUrl, i18n, sanitizer)
        );
    }

    if (state.autoProxyUrl && !state.usingFallbackProxy) {
        appendKeyValue(
            tooltip,
            i18n.t('statusbar.tooltip.systemProxy'),
            getUrlDisplay(state.autoProxyUrl, showUrl, i18n, sanitizer)
        );
    }
}

function appendCommandLinks(tooltip: vscode.MarkdownString, options: StatusBarTooltipOptions): void {
    const { i18n, registeredCommands, showUrl, activity } = options;
    const toggleUrlIcon = showUrl ? '$(eye-closed)' : '$(eye)';
    const toggleUrlLabel = showUrl
        ? i18n.t('statusbar.link.hideProxyUrl')
        : i18n.t('statusbar.link.showProxyUrl');

    const checking = activity?.kind === 'checking' || activity?.kind === 'retrying';
    const toggleLabel = checking
        ? i18n.t(activity.cancellable ? 'statusbar.tooltip.cancelCheck' : 'statusbar.tooltip.turnOff')
        : i18n.t('statusbar.link.toggleMode');
    const commandLinks = [
        { icon: '$(sync)', label: toggleLabel, command: 'otak-proxy.toggleProxy' },
        { icon: '$(gear)', label: i18n.t('statusbar.link.configureManual'), command: 'otak-proxy.configureUrl' },
        { icon: '$(cloud-download)', label: i18n.t('statusbar.link.importSystem'), command: 'otak-proxy.importProxy' },
        { icon: '$(debug-start)', label: i18n.t('statusbar.link.testProxy'), command: 'otak-proxy.testProxy' },
        { icon: toggleUrlIcon, label: toggleUrlLabel, command: 'otak-proxy.toggleShowProxyUrl' }
    ];

    for (const link of commandLinks) {
        if (!registeredCommands.includes(link.command)) {
            Logger.warn(`Command link references unregistered command: ${link.command}`);
        }
    }

    const linkMarkdown = commandLinks
        .map(link => `${link.icon} [${link.label}](command:${link.command})`)
        .join(' &nbsp;&nbsp; ');
    tooltip.appendMarkdown(linkMarkdown);
}
