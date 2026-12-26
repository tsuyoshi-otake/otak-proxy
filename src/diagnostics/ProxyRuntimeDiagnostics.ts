import { execFile } from 'child_process';
import { promisify } from 'util';
import * as vscode from 'vscode';
import { resolveNpmInvocation } from '../utils/NpmInvocation';
import { ProxyMode, ProxyState } from '../core/types';
import {
    createApplyBlockedIssue,
    deriveRuntimeApplyStateFromProxyState,
    ExecutionContext,
    getHighestPriorityIssue,
    ProxyIssue,
    RuntimeApplyState
} from '../core/v3Types';
import { ExecutionContextDetector } from './ExecutionContextDetector';
import { CommandRunner, WindowsProxyDiagnostics, WindowsProxyObservation } from './WindowsProxyDiagnostics';
import { ProxySecretRedactor } from '../security/ProxySecretRedactor';
import { LocalCredentialResolution, ProxyCredentialStore, splitProxyUrl } from '../security/ProxyCredentialStore';
import { readV3Settings } from '../core/V3Settings';
import {
    getProxyPublicUrl,
    hasProxyCredentials,
    planUrlsMissingRequiredCredentials,
    shouldSkipUnauthenticatedApply
} from '../utils/ProxyStateSanitizer';
import { proxyApplyPlanUrls, resolveProxyApplyOptions } from '../core/ProxyApplyPlan';
import { normalizeProxyForComparison } from '../utils/ProxyUrlIdentity';
import { isPerSchemeProxy, normalizeProxyEndpoint } from '../config/DetectedProxyValue';
import { splitCapabilityIssues, vscodeRemoteNotWritableIssue } from '../core/ProxyTargetCapability';
import { asProxyDisabledUnsupportedAutoConfig, createUnsupportedAutoConfigIssue } from './unsupportedAutoConfig';
import { buildConnectionTestObservation } from '../utils/ProxyTestFailure';

export interface ProxyRuntimeDiagnosticsRunOptions {
    bypassSlowCache?: boolean;
}

const execFileAsync = promisify(execFile);
const PROXY_ENV_NAMES = [
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'all_proxy',
    'no_proxy',
    'npm_config_proxy',
    'npm_config_https_proxy',
    'npm_config_noproxy',
    'NPM_CONFIG_PROXY',
    'NPM_CONFIG_HTTPS_PROXY',
    'NPM_CONFIG_NOPROXY'
];

export interface ProxyDiagnosticReport {
    generatedAt: string;
    /** Recorded apply state corrected by this run's issues: never 'applied' while a blocker remains (#78). */
    runtimeState: RuntimeApplyState;
    /** What the last committed apply recorded, before this run's observation. */
    recordedRuntimeState: RuntimeApplyState;
    /** Desired routing from stored state, independent of whether targets converged. */
    desired: { mode: ProxyMode; proxyEnabled: boolean };
    /**
     * Same verdict as runtimeState === 'applied': a recorded failed or blocked apply is not
     * converged even when this run cannot observe a mismatch (#78).
     */
    converged: boolean;
    executionContext: ExecutionContext;
    issueCount: number;
    highestPriorityCategory?: string;
    issues: ProxyIssue[];
    observations: Record<string, unknown>;
}

export interface ProxyRuntimeDiagnosticsOptions {
    commandRunner?: CommandRunner;
}

type DiagnosticPart = { observation: Record<string, unknown>; issues: ProxyIssue[] };

interface SlowDiagnosticsCache {
    expiresAt: number;
    canUseChildProcess: boolean;
    canReadWindowsRegistry: boolean;
    workspaceHostKind: string;
    git?: DiagnosticPart;
    npm?: DiagnosticPart;
    windows?: WindowsProxyObservation;
}

type NpmDiagnosticValues = {
    proxy?: unknown;
    'https-proxy'?: unknown;
    noproxy?: unknown;
    registry?: unknown;
};

const defaultCommandRunner: CommandRunner = async (command, args) => execFileAsync(command, args, {
    timeout: 5000,
    encoding: 'utf8',
    windowsHide: true
});

// These fields are known to contain an endpoint, including the scheme-less
// token@host form. Free-text redaction cannot distinguish that from an email.
// Keep only a verified authority, before constructing either evidence or cache.
function publicEndpoint(value: string | undefined): string | undefined {
    if (!value?.includes('@')) {
        return value;
    }
    try {
        const url = new URL(normalizeProxyEndpoint(value) ?? '');
        if (url.hostname && (url.username || url.password) && url.origin !== 'null') {
            return url.origin;
        }
    } catch {
        // An unreadable credential-bearing value still counts as configured.
    }
    return '<redacted>';
}

function sanitizeConfigInspect(inspect: unknown): unknown {
    if (!inspect || typeof inspect !== 'object') {
        return inspect;
    }
    const output: Record<string, unknown> = {};
    for (const key of ['defaultValue', 'globalValue', 'workspaceValue', 'workspaceFolderValue', 'defaultLanguageValue', 'globalLanguageValue', 'workspaceLanguageValue', 'workspaceFolderLanguageValue']) {
        if (key in inspect) {
            const value = (inspect as Record<string, unknown>)[key];
            output[key] = typeof value === 'string' ? publicEndpoint(value) : value;
        }
    }
    return output;
}

function normalizeNpmValue(value: unknown): string | undefined {
    if (value === undefined || value === null) {
        return undefined;
    }

    const trimmed = Array.isArray(value) ? value.join(',').trim() : String(value).trim();
    return trimmed && trimmed !== 'undefined' && trimmed !== 'null' ? trimmed : undefined;
}

interface GitConfigRead {
    value?: string;
    readFailed?: boolean;
}

/**
 * `git config --get[-regexp]` exits 1 when the requested key/section is simply
 * not present — the normal "not configured" case. Any other exit code (e.g. 3 =
 * unparsable .gitconfig) or a spawn failure (git not installed surfaces a string
 * `code` such as 'ENOENT') means we could not read the value at all, which must
 * not be mistaken for "unset" (#16).
 */
function isGitKeyUnsetError(error: unknown): boolean {
    return (error as { code?: unknown } | null)?.code === 1;
}

/** Off kept the value: it is external or could not be verified as ours, so a residual is advisory. */
function keptByOff(outcome: string | undefined): boolean {
    return outcome === 'preservedExternal' || outcome === 'ownershipUnverified';
}

export class ProxyRuntimeDiagnostics {
    private readonly redactor = new ProxySecretRedactor();
    private readonly commandRunner: CommandRunner;
    private readonly windowsDiagnostics: WindowsProxyDiagnostics;
    private slowCache: SlowDiagnosticsCache | undefined;
    private slowDiagnosticsInFlight: Promise<SlowDiagnosticsCache> | undefined;

    constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly stateProvider: () => Promise<ProxyState>,
        options: ProxyRuntimeDiagnosticsOptions = {}
    ) {
        this.commandRunner = options.commandRunner ?? defaultCommandRunner;
        this.windowsDiagnostics = new WindowsProxyDiagnostics(this.commandRunner);
    }

    async run(options: ProxyRuntimeDiagnosticsRunOptions = {}): Promise<ProxyDiagnosticReport> {
        const state = await this.stateProvider();
        const executionContext = new ExecutionContextDetector(this.context).detect();
        const knownSecrets = this.collectKnownSecrets(state);
        const issues: ProxyIssue[] = [];
        const observations: Record<string, unknown> = {};

        const applyBlocked = this.collectApplyBlocked(state);
        if (applyBlocked) {
            observations.applyBlocked = applyBlocked.evidence.applyBlocked;
            issues.push(applyBlocked);
        }

        const vscodeDiagnostics = this.collectVSCodeDiagnostics();
        observations.vscode = vscodeDiagnostics.observation;
        issues.push(...vscodeDiagnostics.issues);

        const terminalDiagnostics = this.collectTerminalDiagnostics();
        observations.terminal = terminalDiagnostics.observation;
        issues.push(...terminalDiagnostics.issues);

        const slowDiagnostics = await this.collectSlowDiagnostics(executionContext, options.bypassSlowCache === true);
        if (slowDiagnostics.git && slowDiagnostics.npm) {
            const git = slowDiagnostics.git;
            const npm = slowDiagnostics.npm;
            observations.git = git.observation;
            observations.npm = npm.observation;
            issues.push(...git.issues, ...npm.issues);
        } else {
            issues.push(this.issue('diagnostics.childProcess.unavailable', 'capabilityUnavailable', 'informational', 'diagnostics.childProcess', 'web', {
                source: 'executionContext',
                capability: 'unsupported',
                evidence: { reason: 'child_process is unavailable in this context' }
            }));
        }

        const proxyDisabled = this.expectsProxyDisabled(state);
        if (slowDiagnostics.windows) {
            // Only cache the OS snapshot. A toggle changes whether a remaining
            // WinHTTP proxy is relevant even when the snapshot hasn't expired.
            observations.windows = slowDiagnostics.windows;
            issues.push(...this.windowsDiagnostics.toIssues(slowDiagnostics.windows, proxyDisabled));
        } else if (executionContext.workspaceHostKind !== 'localWindows') {
            issues.push(this.issue('windows.diagnostics.unavailable', 'capabilityUnavailable', 'informational', 'windows', 'unavailable', {
                source: 'executionContext',
                capability: 'unsupported',
                evidence: { workspaceHostKind: executionContext.workspaceHostKind }
            }));
        }

        issues.push(...await this.collectCredentialIssues(state));

        issues.push(...this.collectManagedConvergenceIssues(state, {
            git: slowDiagnostics.git?.observation,
            npm: slowDiagnostics.npm?.observation,
            vscode: vscodeDiagnostics.observation
        }, executionContext.canWriteVSCodeUserSettings));
        issues.push(...this.collectSplitProxyIssues(state));
        issues.push(...this.collectUnsupportedAutoConfigFromState(state, issues));
        // Downgrade unsupported PAC/WPAD consistently across all sources (#93).
        const reportedIssues = proxyDisabled
            ? issues.map(asProxyDisabledUnsupportedAutoConfig)
            : issues;

        const connectionTest = buildConnectionTestObservation(state.lastTestResult);
        if (connectionTest) {
            observations.connectionTest = connectionTest;
        }

        // Issue codes, targets and actions are also the remediation protocol.
        // A username such as "git" must never change those identifiers (#193).
        const sanitizedIssues = reportedIssues.map(issue => ({
            ...issue,
            ...this.redactor.redactFields({
                expectedSanitized: issue.expectedSanitized,
                actualSanitized: issue.actualSanitized,
                evidence: issue.evidence
            }, knownSecrets),
            // PAC fingerprints may also include the observed PAC URL.
            fingerprint: issue.fingerprint.includes('://')
                ? this.redactor.redactString(issue.fingerprint, knownSecrets)
                : issue.fingerprint
        }));
        const sanitizedObservations = this.redactor.redactFields(observations, knownSecrets);
        const highest = getHighestPriorityIssue(sanitizedIssues);

        const runtimeState = deriveRuntimeApplyStateFromProxyState(state, reportedIssues);

        return {
            generatedAt: new Date().toISOString(),
            runtimeState,
            recordedRuntimeState: deriveRuntimeApplyStateFromProxyState(state),
            desired: { mode: state.mode, proxyEnabled: !proxyDisabled },
            converged: runtimeState === 'applied',
            executionContext,
            issueCount: sanitizedIssues.length,
            highestPriorityCategory: highest?.category,
            issues: sanitizedIssues,
            observations: sanitizedObservations
        };
    }

    private collectKnownSecrets(state: ProxyState): string[] {
        const values = [
            state.manualProxyUrl,
            state.autoProxyUrl,
            state.autoHttpProxyUrl,
            state.autoHttpsProxyUrl,
            state.lastSystemProxyUrl,
            state.fallbackProxyUrl
        ];
        const secrets: string[] = [];
        for (const value of values) {
            if (!value) {
                continue;
            }
            try {
                const split = splitProxyUrl(value);
                if (split.credentials?.username) {
                    secrets.push(split.credentials.username);
                }
                if (split.credentials?.password) {
                    secrets.push(split.credentials.password);
                    if (split.credentials.username) {
                        secrets.push(`${split.credentials.username}:${split.credentials.password}`);
                    }
                }
            } catch {
                // malformed values are still handled by generic redaction
            }
        }
        return secrets;
    }

    private async collectSlowDiagnostics(executionContext: ExecutionContext, bypassCache: boolean): Promise<SlowDiagnosticsCache> {
        const settings = readV3Settings();
        const now = Date.now();
        if (!bypassCache &&
            this.slowCache &&
            this.slowCache.expiresAt > now &&
            this.slowCache.canUseChildProcess === executionContext.canUseChildProcess &&
            this.slowCache.canReadWindowsRegistry === executionContext.canReadWindowsRegistry &&
            this.slowCache.workspaceHostKind === executionContext.workspaceHostKind) {
            return this.slowCache;
        }

        // Multiple apply/monitor paths can request a fresh report at the same
        // time. Share one collection so a load spike does not multiply Git,
        // npm, and Windows diagnostic processes.
        if (this.slowDiagnosticsInFlight) {
            return this.slowDiagnosticsInFlight;
        }

        const collection = this.collectSlowDiagnosticsFresh(executionContext, settings.slowDiagnosticsTtlMs, now);
        this.slowDiagnosticsInFlight = collection;
        try {
            return await collection;
        } finally {
            if (this.slowDiagnosticsInFlight === collection) {
                this.slowDiagnosticsInFlight = undefined;
            }
        }
    }

    private async collectSlowDiagnosticsFresh(
        executionContext: ExecutionContext,
        slowDiagnosticsTtlMs: number,
        now: number
    ): Promise<SlowDiagnosticsCache> {

        const cache: SlowDiagnosticsCache = {
            expiresAt: now + slowDiagnosticsTtlMs,
            canUseChildProcess: executionContext.canUseChildProcess,
            canReadWindowsRegistry: executionContext.canReadWindowsRegistry,
            workspaceHostKind: executionContext.workspaceHostKind
        };

        if (executionContext.canUseChildProcess) {
            const [git, npm] = await Promise.all([
                this.collectGitDiagnostics(),
                this.collectNpmDiagnostics()
            ]);
            cache.git = git;
            cache.npm = npm;
        }

        if (executionContext.canReadWindowsRegistry) {
            cache.windows = await this.windowsDiagnostics.observe();
        }

        this.slowCache = cache;
        return cache;
    }

    private collectVSCodeDiagnostics(): { observation: Record<string, unknown>; issues: ProxyIssue[] } {
        const config = vscode.workspace.getConfiguration('http');
        const proxy = publicEndpoint(config.get<string>('proxy'));
        const proxySupport = config.get<string>('proxySupport');
        const noProxy = config.get<string[]>('noProxy');
        const argvProxyFlags = process.argv
            .filter(arg => /--(?:proxy-server|proxy-pac-url|no-proxy-server|proxy-bypass-list)/.test(arg))
            .map(arg => arg.includes('@') ? '<redacted>' : arg);
        const issues: ProxyIssue[] = [];

        if (proxy && proxySupport === 'off') {
            issues.push(this.issue('vscode.proxySupport.off', 'externalOverride', 'advisoryResidualRisk', 'vscode.http.proxySupport', 'workspaceHost', {
                actualSanitized: proxySupport,
                source: 'vscode',
                capability: 'readOnly',
                userAction: 'changeSetting',
                evidence: { proxySupport, proxy }
            }));
        }

        if (argvProxyFlags.length > 0) {
            issues.push(this.issue('vscode.launch.proxyFlags', 'needsRestart', 'advisoryResidualRisk', 'vscode.launch.argv', 'workspaceHost', {
                source: 'process.argv',
                capability: 'readOnly',
                userAction: 'restartVSCode',
                evidence: { argvProxyFlags }
            }));
        }

        return {
            observation: {
                proxy,
                proxySupport,
                noProxy: Array.isArray(noProxy) ? noProxy.map(publicEndpoint) : undefined,
                proxyInspect: sanitizeConfigInspect(config.inspect<string>('proxy')),
                proxySupportInspect: sanitizeConfigInspect(config.inspect<string>('proxySupport'))
            },
            issues
        };
    }

    private collectTerminalDiagnostics(): { observation: Record<string, unknown>; issues: ProxyIssue[] } {
        const inheritedEnv = Object.fromEntries(
            PROXY_ENV_NAMES
                .filter(name => process.env[name])
                .map(name => [name, publicEndpoint(process.env[name])])
        );
        const collection = (this.context as Partial<vscode.ExtensionContext>).environmentVariableCollection;
        const mutators: Record<string, unknown> = {};
        if (collection) {
            for (const [variable, mutator] of collection) {
                if (PROXY_ENV_NAMES.includes(variable)) {
                    mutators[variable] = {
                        type: mutator.type,
                        value: publicEndpoint(mutator.value),
                        options: mutator.options
                    };
                }
            }
        }

        const issues: ProxyIssue[] = [];
        if (Object.keys(inheritedEnv).length > 0) {
            issues.push(this.issue('terminal.inheritedProxyEnv', 'externalOverride', 'advisoryResidualRisk', 'terminal.env.inherited', 'workspaceHost', {
                source: 'process.env',
                capability: 'readOnly',
                evidence: { inheritedEnv }
            }));
        }

        if (vscode.window.terminals.length > 0) {
            issues.push(this.issue('terminal.existingTerminals', 'needsNewTerminal', 'advisoryResidualRisk', 'terminal.existing', 'workspaceHost', {
                source: 'vscode.window.terminals',
                capability: 'readOnly',
                userAction: 'openNewTerminal',
                evidence: { terminalCount: vscode.window.terminals.length }
            }));
        }

        const ownedVars = Object.keys(mutators).sort();
        const maskedVars = ownedVars.filter(name => {
            const mutator = mutators[name];
            return typeof mutator === 'object' && mutator !== null && (mutator as { value?: unknown }).value === '';
        });

        return {
            observation: {
                inheritedEnv,
                mutators,
                ownedVars,
                maskedVars,
                terminalCount: vscode.window.terminals.length,
                collectionPersistent: collection?.persistent,
                collectionDescription: collection?.description?.toString()
            },
            issues
        };
    }

    private async collectGitDiagnostics(): Promise<{ observation: Record<string, unknown>; issues: ProxyIssue[] }> {
        const observation: Record<string, unknown> = {};
        const issues: ProxyIssue[] = [];
        const [httpProxy, httpsProxy, overrides] = await Promise.all([
            this.readGitConfig(['config', '--global', '--get', 'http.proxy']),
            this.readGitConfig(['config', '--global', '--get', 'https.proxy']),
            this.readGitConfig(['config', '--get-regexp', '^(remote\\..*\\.proxy|http\\..*\\.proxy)$'])
        ]);
        observation.httpProxy = publicEndpoint(httpProxy.value);
        observation.legacyHttpsProxy = publicEndpoint(httpsProxy.value);
        // A regexp result may contain several values and a URL in the key.
        observation.overrides = overrides.value?.includes('@') ? '<redacted>' : overrides.value;
        observation.routingKey = 'http.proxy';
        observation.routingCapability = 'lossy-single-http.proxy';
        observation.httpsProxyWritten = false;
        observation.legacyHttpsProxyRole = 'non-routing';
        observation.requestedProxyKind = 'singleProxy';
        // Only `http.proxy` feeds routing convergence. `https.proxy` is leftover
        // and is not a second routing plane; a leftover read failure must not
        // look like "routing unset" (#16, #55).
        observation.readFailed = Boolean(httpProxy.readFailed);

        if (httpsProxy.value) {
            issues.push(this.issue('git.legacyHttpsProxy', 'capabilityUnavailable', 'informational', 'git.global.https.proxy', 'workspaceHost', {
                source: 'git config',
                capability: 'unsupported',
                evidence: {
                    legacyHttpsProxy: observation.legacyHttpsProxy,
                    routingRole: 'non-routing',
                    gitRoutingKey: 'http.proxy',
                    httpsProxyWritten: false
                }
            }));
        }
        if (overrides.value) {
            issues.push(this.issue('git.effectiveOverride', 'externalOverride', 'informational', 'git.override', 'workspaceHost', {
                source: 'git config',
                capability: 'readOnly',
                evidence: { overrides: observation.overrides }
            }));
        }

        return { observation, issues };
    }

    private async collectNpmDiagnostics(): Promise<{ observation: Record<string, unknown>; issues: ProxyIssue[] }> {
        const { values, readFailed } = await this.readNpmConfigValues();
        const proxy = publicEndpoint(normalizeNpmValue(values.proxy));
        const httpsProxy = publicEndpoint(normalizeNpmValue(values['https-proxy']));
        const noproxy = publicEndpoint(normalizeNpmValue(values.noproxy));
        const registry = publicEndpoint(normalizeNpmValue(values.registry));
        // A failed read (timeout, missing npm, unparsable output) must not look
        // like "proxy unset" to the convergence checks (#93, same rule as #16).
        const observation = { proxy, httpsProxy, noproxy, registry, readFailed };
        const issues: ProxyIssue[] = [];

        if (noproxy) {
            issues.push(this.issue('npm.noproxy', 'info', 'informational', 'npm.noproxy', 'workspaceHost', {
                source: 'npm config',
                capability: 'readOnly',
                evidence: { noproxy, registry }
            }));
        }

        return { observation, issues };
    }

    /**
     * Surfaces Auto's last unsupported PAC/WPAD observation on Diagnose so the
     * two paths share kind/capability. Windows already emits the same issue from
     * WinINet observation, so skip duplicates.
     */
    private collectUnsupportedAutoConfigFromState(state: ProxyState, existing: readonly ProxyIssue[]): ProxyIssue[] {
        if (state.lastDetectionCapability !== 'unsupported') {
            return [];
        }
        const kind = state.lastDetectionKind;
        if (kind !== 'pac' && kind !== 'wpad') {
            return [];
        }

        const source = state.lastDetectionSource;
        const spec = source === 'windows' && kind === 'wpad'
            ? { id: 'windows.wininet.wpad', targetId: 'windows.wininet', targetHost: 'windowsHost' as const, origin: 'registry' }
            : source === 'windows'
                ? { id: 'windows.wininet.pac', targetId: 'windows.wininet', targetHost: 'windowsHost' as const, origin: 'registry' }
                : source === 'linux'
                    ? { id: 'linux.gnome.auto', targetId: 'linux.gnome', targetHost: 'workspaceHost' as const, origin: 'gsettings' }
                    : source === 'macos'
                        ? { id: 'macos.autoproxy.pac', targetId: 'macos.network', targetHost: 'workspaceHost' as const, origin: 'networksetup' }
                        : undefined;
        if (!spec || existing.some(issue => issue.id === spec.id)) {
            return [];
        }

        return [createUnsupportedAutoConfigIssue({
            id: spec.id,
            targetId: spec.targetId,
            targetHost: spec.targetHost,
            source: spec.origin,
            kind
        })];
    }

    private collectManagedConvergenceIssues(
        state: ProxyState,
        observations: { git?: Record<string, unknown>; npm?: Record<string, unknown>; vscode?: Record<string, unknown> },
        canWriteVSCodeUserSettings: boolean
    ): ProxyIssue[] {
        const issues: ProxyIssue[] = [];
        const gitReadFailed = this.observedFlag(observations.git, 'readFailed');

        // When we manage git's proxy but could not read git config at all (e.g.
        // an unparsable .gitconfig or a missing git binary), we cannot verify
        // convergence. Surface it as informational and skip the retryable git
        // mismatch/residual below: retries cannot fix a read failure, and
        // treating an unreadable value as "unset" would demand pointless apply
        // retries (#16).
        if (state.gitConfigured && gitReadFailed) {
            issues.push(this.issue('git.readUnavailable', 'capabilityUnavailable', 'informational', 'git.global.proxy', 'workspaceHost', {
                source: 'git config',
                capability: 'unsupported',
                evidence: {
                    mode: state.mode,
                    autoModeOff: state.autoModeOff,
                    gitConfigured: state.gitConfigured
                }
            }));
        }

        // Same rule for npm: an unreadable npm config cannot prove a mismatch or
        // a residual, so it is informational and the npm checks below are
        // skipped instead of reporting "unset" (#93).
        const npmReadFailed = this.observedFlag(observations.npm, 'readFailed');
        if (state.npmConfigured && npmReadFailed) {
            issues.push(this.issue('npm.readUnavailable', 'capabilityUnavailable', 'informational', 'npm.user.proxy', 'workspaceHost', {
                source: 'npm config',
                capability: 'unsupported',
                evidence: {
                    mode: state.mode,
                    autoModeOff: state.autoModeOff,
                    npmConfigured: state.npmConfigured
                }
            }));
        }

        if (this.expectsProxyDisabled(state)) {
            issues.push(...this.collectManagedResidualIssues(state, observations, canWriteVSCodeUserSettings));
            return issues;
        }

        // A remote window writes no http.proxy, so its value is not judged below;
        // the advisory says why, and only while the proxy is expected active (#108).
        if (!canWriteVSCodeUserSettings) {
            issues.push(vscodeRemoteNotWritableIssue('executionContext'));
        }

        const expectedProxy = this.expectedActiveProxyUrl(state);
        if (!expectedProxy) {
            return issues;
        }

        const gitHttpProxy = this.observedString(observations.git, 'httpProxy');
        const gitHttpsProxy = this.observedString(observations.git, 'legacyHttpsProxy');
        if (state.gitConfigured && !gitReadFailed &&
            !this.proxyMatchesExpected(gitHttpProxy, expectedProxy)) {
            issues.push(this.issue('git.managedProxyMismatch', 'applyFailed', 'blocksConvergence', 'git.global.proxy', 'workspaceHost', {
                expectedSanitized: expectedProxy,
                actualSanitized: gitHttpProxy ?? 'unset',
                source: 'git config',
                capability: 'readOnly',
                evidence: {
                    mode: state.mode,
                    autoModeOff: state.autoModeOff,
                    gitConfigured: state.gitConfigured,
                    expectedProxy,
                    routingKey: 'http.proxy',
                    httpProxy: gitHttpProxy,
                    legacyHttpsProxy: gitHttpsProxy,
                    leftoverHttpsProxyDoesNotAffectRouting: true
                }
            }));
        }

        const npmProxy = this.observedString(observations.npm, 'proxy');
        const npmHttpsProxy = this.observedString(observations.npm, 'httpsProxy');
        const expectedNpmHttp = state.autoHttpProxyUrl || expectedProxy;
        const expectedNpmHttps = state.autoHttpsProxyUrl || expectedProxy;
        if (state.npmConfigured && !npmReadFailed &&
            (!this.proxyMatchesExpected(npmProxy, expectedNpmHttp) ||
                !this.proxyMatchesExpected(npmHttpsProxy, expectedNpmHttps))) {
            issues.push(this.issue('npm.managedProxyMismatch', 'applyFailed', 'blocksConvergence', 'npm.user.proxy', 'workspaceHost', {
                expectedSanitized: expectedProxy,
                actualSanitized: npmProxy ?? npmHttpsProxy ?? 'unset',
                source: 'npm config',
                capability: 'readOnly',
                evidence: {
                    mode: state.mode,
                    autoModeOff: state.autoModeOff,
                    npmConfigured: state.npmConfigured,
                    expectedProxy,
                    expectedHttpProxy: expectedNpmHttp,
                    expectedHttpsProxy: expectedNpmHttps,
                    proxy: npmProxy,
                    httpsProxy: npmHttpsProxy
                }
            }));
        }

        const vscodeProxy = this.observedString(observations.vscode, 'proxy');
        if (canWriteVSCodeUserSettings && state.vscodeConfigured && !this.proxyMatchesExpected(vscodeProxy, expectedProxy)) {
            issues.push(this.issue('vscode.managedProxyMismatch', 'applyFailed', 'blocksConvergence', 'vscode.http.proxy', 'workspaceHost', {
                expectedSanitized: expectedProxy,
                actualSanitized: vscodeProxy ?? 'unset',
                source: 'vscode',
                capability: 'readOnly',
                evidence: {
                    mode: state.mode,
                    autoModeOff: state.autoModeOff,
                    vscodeConfigured: state.vscodeConfigured,
                    expectedProxy,
                    proxy: vscodeProxy
                }
            }));
        }

        return issues;
    }

    private collectApplyBlocked(state: ProxyState): ProxyIssue | undefined {
        if (state.applyBlocked === 'untrustedWorkspace' || vscode.workspace.isTrusted === false) {
            return createApplyBlockedIssue('untrustedWorkspace');
        }
        if (state.applyBlocked) {
            return createApplyBlockedIssue(state.applyBlocked);
        }
        return undefined;
    }

    private collectManagedResidualIssues(
        state: ProxyState,
        observations: { git?: Record<string, unknown>; npm?: Record<string, unknown>; vscode?: Record<string, unknown> },
        canWriteVSCodeUserSettings: boolean
    ): ProxyIssue[] {
        const issues: ProxyIssue[] = [];
        const gitHttpProxy = this.observedString(observations.git, 'httpProxy');
        const gitHttpsProxy = this.observedString(observations.git, 'legacyHttpsProxy');
        if (gitHttpProxy) {
            const preserved = keptByOff(state.targetOutcomes?.git);
            issues.push(this.issue('git.managedProxyResidual', preserved ? 'externalOverride' : 'applyFailed', preserved ? 'advisoryResidualRisk' : 'blocksConvergence', 'git.global.proxy', 'workspaceHost', {
                expectedSanitized: 'unset',
                actualSanitized: gitHttpProxy,
                source: 'git config',
                capability: 'readOnly',
                evidence: {
                    mode: state.mode,
                    autoModeOff: state.autoModeOff,
                    gitConfigured: state.gitConfigured,
                    routingKey: 'http.proxy',
                    httpProxy: gitHttpProxy,
                    legacyHttpsProxy: gitHttpsProxy
                }
            }));
        }

        const npmProxy = this.observedString(observations.npm, 'proxy');
        const npmHttpsProxy = this.observedString(observations.npm, 'httpsProxy');
        if (npmProxy || npmHttpsProxy) {
            const preserved = keptByOff(state.targetOutcomes?.npm);
            issues.push(this.issue('npm.managedProxyResidual', preserved ? 'externalOverride' : 'applyFailed', preserved ? 'advisoryResidualRisk' : 'blocksConvergence', 'npm.user.proxy', 'workspaceHost', {
                expectedSanitized: 'unset',
                actualSanitized: npmProxy ?? npmHttpsProxy,
                source: 'npm config',
                capability: 'readOnly',
                evidence: {
                    mode: state.mode,
                    autoModeOff: state.autoModeOff,
                    npmConfigured: state.npmConfigured,
                    proxy: npmProxy,
                    httpsProxy: npmHttpsProxy
                }
            }));
        }

        const vscodeProxy = this.observedString(observations.vscode, 'proxy');
        if (canWriteVSCodeUserSettings && vscodeProxy) {
            const preserved = keptByOff(state.targetOutcomes?.vscode);
            issues.push(this.issue('vscode.managedProxyResidual', preserved ? 'externalOverride' : 'applyFailed', preserved ? 'advisoryResidualRisk' : 'blocksConvergence', 'vscode.http.proxy', 'workspaceHost', {
                expectedSanitized: 'unset',
                actualSanitized: vscodeProxy,
                source: 'vscode',
                capability: 'readOnly',
                evidence: {
                    mode: state.mode,
                    autoModeOff: state.autoModeOff,
                    vscodeConfigured: state.vscodeConfigured,
                    proxy: vscodeProxy
                }
            }));
        }

        return issues;
    }

    private async collectCredentialIssues(state: ProxyState): Promise<ProxyIssue[]> {
        if (this.expectsProxyDisabled(state)) {
            return [];
        }

        const expected = state.mode === ProxyMode.Auto
            ? (state.autoProxyUrl || state.fallbackProxyUrl)
            : state.manualProxyUrl;
        if (!expected) {
            return [];
        }

        // Per address, like the apply gate (#139): the per-address list alone
        // decides when present — the aggregate flag would also claim a
        // credential-free active URL needs credentials merely because an
        // unrelated field (the manual fallback, say) carries them.
        const missingRequired = state.authRequiredProxyUrls && state.authRequiredProxyUrls.length > 0
            ? planUrlsMissingRequiredCredentials(state, this.applyPlanUrls(state, expected))
            : [];
        const required = hasProxyCredentials(expected) ||
            (state.authRequiredProxyUrls && state.authRequiredProxyUrls.length > 0
                ? missingRequired.length > 0
                : state.requiresAuth === true);
        const publicUrl = getProxyPublicUrl(expected) || expected;

        const credentialStore = new ProxyCredentialStore(this.context.secrets);
        let resolutionUrl = publicUrl;
        let resolution: LocalCredentialResolution;
        if (missingRequired.length > 0) {
            // The gate skips the whole plan when ANY planned address lacks
            // credentials, so resolving only the primary hides an unresolved
            // companion: resolve each missing address and report the first
            // this machine cannot supply (#139).
            resolution = { availability: 'availableOnThisMachine' };
            for (const missingUrl of missingRequired) {
                const candidate = await credentialStore.resolveLocalCredentials(missingUrl, true);
                if (candidate.availability !== 'notRequired' && candidate.availability !== 'availableOnThisMachine') {
                    resolution = candidate;
                    resolutionUrl = missingUrl;
                    break;
                }
            }
        } else {
            resolution = await credentialStore.resolveLocalCredentials(publicUrl, required);
        }

        if (resolution.availability === 'notRequired' || resolution.availability === 'availableOnThisMachine') {
            return [];
        }

        const secretStorageUnavailable = resolution.availability === 'secretStorageUnavailable';
        return [this.issue(
            'proxy.localCredential.unresolved',
            secretStorageUnavailable ? 'capabilityUnavailable' : 'needsCredentialConsent',
            'requiresUserDecision',
            'proxy.credentials',
            'workspaceHost',
            {
                expectedSanitized: resolutionUrl,
                source: 'localCredential',
                capability: secretStorageUnavailable ? 'unsupported' : 'permissionRequired',
                autoAction: 'skipped',
                userAction: resolution.availability === 'needsReEntry' ? 'changeSetting' : 'showDetails',
                evidence: {
                    localCredentialAvailability: resolution.availability,
                    requiresAuth: state.requiresAuth === true
                }
            }
        )];
    }

    private collectSplitProxyIssues(state: ProxyState): ProxyIssue[] {
        if (this.expectsProxyDisabled(state)) {
            return [];
        }
        if (!isPerSchemeProxy(state.autoProxyKind, state.autoHttpProxyUrl, state.autoHttpsProxyUrl) && !state.detectedBypass) {
            return [];
        }
        return splitCapabilityIssues({
            kind: state.autoProxyKind,
            httpUrl: state.autoHttpProxyUrl,
            httpsUrl: state.autoHttpsProxyUrl,
            bypass: state.detectedBypass,
            source: state.lastDetectionSource ?? 'detection'
        });
    }

    private expectedActiveProxyUrl(state: ProxyState): string | undefined {
        if (state.mode === ProxyMode.Off) {
            return undefined;
        }
        if (state.mode === ProxyMode.Auto) {
            if (state.autoModeOff === true) {
                return undefined;
            }
            const url = state.autoProxyUrl || state.fallbackProxyUrl;
            // The same skip the apply gate computes for this URL's write plan
            // (#139): a credential the plan is missing means no write was
            // expected, while an unrelated credentialed field leaves the
            // expected URL — and its mismatches — in place.
            if (url && shouldSkipUnauthenticatedApply(state, this.applyPlanUrls(state, url))) {
                return undefined;
            }
            return url;
        }
        return state.manualProxyUrl;
    }

    /**
     * The write plan the apply gate judges for one expected URL (#139): the
     * URL plus the per-scheme split/bypass the state carries for it — the same
     * set ProxyApplyAttempt and the startup/sync gates evaluate.
     */
    private applyPlanUrls(state: ProxyState, url: string): string[] {
        return proxyApplyPlanUrls(url, resolveProxyApplyOptions(url, undefined, state));
    }

    private expectsProxyDisabled(state: ProxyState): boolean {
        return state.mode === ProxyMode.Off ||
            (state.mode === ProxyMode.Auto && state.autoModeOff === true && !state.usingFallbackProxy);
    }

    private observedString(observation: Record<string, unknown> | undefined, key: string): string | undefined {
        const value = observation?.[key];
        return typeof value === 'string' && value.trim() ? value : undefined;
    }

    private observedFlag(observation: Record<string, unknown> | undefined, key: string): boolean {
        return observation?.[key] === true;
    }

    private proxyMatchesExpected(observed: string | undefined, expected: string): boolean {
        if (!observed) {
            return false;
        }
        return normalizeProxyForComparison(observed) === normalizeProxyForComparison(expected);
    }

    private async readGitConfig(args: string[]): Promise<GitConfigRead> {
        try {
            const { stdout } = await this.commandRunner('git', args);
            return { value: stdout.trim() || undefined };
        } catch (error) {
            // Exit 1 means the key is unset; anything else (bad config, missing
            // git) is a read failure we must not report as "unset" (#16).
            if (isGitKeyUnsetError(error)) {
                return { value: undefined };
            }
            return { value: undefined, readFailed: true };
        }
    }

    private async readNpmConfigValues(): Promise<{ values: NpmDiagnosticValues; readFailed: boolean }> {
        try {
            const invocation = resolveNpmInvocation(['config', 'list', '--json'], {
                isWindows: process.platform === 'win32',
                env: process.env
            });
            const { stdout } = await this.commandRunner(invocation.command, invocation.args);
            const parsed: unknown = JSON.parse(stdout);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                return { values: {}, readFailed: true };
            }
            return { values: parsed as NpmDiagnosticValues, readFailed: false };
        } catch {
            return { values: {}, readFailed: true };
        }
    }

    private issue(
        id: string,
        category: ProxyIssue['category'],
        impact: ProxyIssue['impact'],
        targetId: string,
        targetHost: ProxyIssue['targetHost'],
        options: Partial<Omit<ProxyIssue, 'id' | 'fingerprint' | 'category' | 'impact' | 'targetId' | 'targetHost'>> = {}
    ): ProxyIssue {
        return {
            id,
            // Stable across restarts and windows: this keys the cross-window
            // notification cooldown persisted in globalState.
            fingerprint: `${id}:${targetId}`,
            category,
            impact,
            targetId,
            targetHost,
            source: options.source ?? 'diagnostics',
            capability: options.capability ?? 'readOnly',
            autoAction: options.autoAction ?? 'none',
            userAction: options.userAction ?? 'showDetails',
            evidence: options.evidence ?? {},
            expectedSanitized: options.expectedSanitized,
            actualSanitized: options.actualSanitized
        };
    }
}
