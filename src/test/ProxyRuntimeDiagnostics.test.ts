import * as assert from 'assert';
import * as vscode from 'vscode';
import { ProxyMode, ProxyState } from '../core/types';
import { ProxyRuntimeDiagnostics } from '../diagnostics/ProxyRuntimeDiagnostics';
import { CommandRunner } from '../diagnostics/WindowsProxyDiagnostics';
import { PlatformMocker } from './crossPlatformMockers';
import { buildDiagnosticsOutput } from '../commands/DiagnoseProxyCommand';

function createContext(): vscode.ExtensionContext {
    return {
        extension: {
            extensionKind: vscode.ExtensionKind.Workspace
        }
    } as unknown as vscode.ExtensionContext;
}

function stubOtakProxyConfiguration(): () => void {
    const original = vscode.workspace.getConfiguration;
    (vscode.workspace as unknown as { getConfiguration: typeof vscode.workspace.getConfiguration }).getConfiguration =
        ((section?: string) => {
            if (section === 'otakProxy') {
                return {
                    get: (_key: string, defaultValue?: unknown) => defaultValue
                } as unknown as vscode.WorkspaceConfiguration;
            }
            return original(section);
        }) as typeof vscode.workspace.getConfiguration;

    return () => {
        (vscode.workspace as unknown as { getConfiguration: typeof vscode.workspace.getConfiguration }).getConfiguration = original;
    };
}

suite('ProxyRuntimeDiagnostics Test Suite', () => {
    test('bare userinfo is removed from proxy fields before caching or copying a report (#193)', async () => {
        const restoreConfig = stubOtakProxyConfiguration();
        const original = process.env.HTTP_PROXY;
        const bare = 'privateMarker@proxy.example:3128';
        process.env.HTTP_PROXY = bare;
        let reads = 0;
        const diagnostics = new ProxyRuntimeDiagnostics(createContext(), async () => ({ mode: ProxyMode.Off }), {
            commandRunner: async (command, args) => {
                if (args.includes('--json')) {
                    reads++;
                    return { stdout: JSON.stringify({
                        proxy: bare, 'https-proxy': bare, noproxy: [bare], registry: 'https://' + bare
                    }), stderr: '' };
                }
                return {
                    stdout: command !== 'git' ? '' : args.includes('--get-regexp') ? 'remote.origin.proxy ' + bare : bare,
                    stderr: ''
                };
            }
        });
        try {
            for (const report of [await diagnostics.run(), await diagnostics.run()]) {
                assert.doesNotMatch(JSON.stringify(buildDiagnosticsOutput(report, undefined)), /privateMarker/);
                for (const source of ['terminal', 'git', 'npm']) {
                    assert.match(JSON.stringify(report.observations[source]), /proxy\.example:3128/);
                }
                assert.ok(report.issues.some(issue => issue.id === 'git.managedProxyResidual'));
            }
            assert.strictEqual(reads, 1);
            assert.doesNotMatch(JSON.stringify(diagnostics['slowCache']), /privateMarker/);
        } finally {
            if (original === undefined) {
                delete process.env.HTTP_PROXY;
            } else {
                process.env.HTTP_PROXY = original;
            }
            restoreConfig();
        }
    });

    test('known secrets cannot rewrite issue IDs, actions or convergence decisions (#193)', async () => {
        const restoreConfig = stubOtakProxyConfiguration();
        try {
            const diagnostics = new ProxyRuntimeDiagnostics(createContext(), async () => ({
                mode: ProxyMode.Auto,
                autoProxyUrl: 'http://new.example:8080',
                manualProxyUrl: 'http://git:o@fallback.example:8080',
                gitConfigured: true,
                targetOutcomes: { git: 'configured' }
            }), {
                commandRunner: async (command, args) => ({
                    stdout: command === 'git' && args.includes('http.proxy') ? 'http://old.example:8080' : '{}',
                    stderr: ''
                })
            });
            const report = await diagnostics.run();
            const issue = report.issues.find(item => item.id === 'git.managedProxyMismatch');
            assert.ok(issue);
            assert.strictEqual(issue.targetId, 'git.global.proxy');
            assert.strictEqual(issue.impact, 'blocksConvergence');
            assert.strictEqual(issue.autoAction, 'none');
            assert.strictEqual(report.runtimeState, 'partial');
            assert.strictEqual(report.converged, false);
        } finally {
            restoreConfig();
        }
    });

    test('WinHTTP residual follows Off, On and waiting across a shared snapshot (#192)', async () => {
        const restoreConfig = stubOtakProxyConfiguration();
        const restorePlatform = PlatformMocker.mockPlatform('win32');
        let state = { mode: ProxyMode.Off } as ProxyState;
        const calls: string[][] = [];
        const runner: CommandRunner = async (command, args) => {
            let stdout = args.includes('--json') ? '{}' : '';
            if (command === 'netsh') {
                calls.push(args);
                stdout = 'Proxy Server(s) : http://person:hidden-password@win.example:8080';
            }
            return { stdout, stderr: '' };
        };
        const diagnostics = new ProxyRuntimeDiagnostics(createContext(), async () => state, { commandRunner: runner });
        const hasResidual = async () => {
            const report = await diagnostics.run();
            assert.doesNotMatch(JSON.stringify(report), /hidden-password/);
            return report.issues.some(issue => issue.id === 'windows.winhttp.residual');
        };
        try {
            assert.deepStrictEqual(await Promise.all([hasResidual(), hasResidual()]), [true, true]);
            state = { ...state, mode: ProxyMode.Auto, autoProxyUrl: 'http://win.example:8080' };
            assert.strictEqual(await hasResidual(), false);
            state = { ...state, autoModeOff: true };
            assert.strictEqual(await hasResidual(), true);
            state = { ...state, usingFallbackProxy: true };
            assert.strictEqual(await hasResidual(), false);
            assert.deepStrictEqual(calls, [['winhttp', 'show', 'proxy']]);
        } finally {
            restorePlatform();
            restoreConfig();
        }
    });

    test('uses one npm config snapshot for concurrent slow diagnostics', async () => {
        const restoreConfig = stubOtakProxyConfiguration();
        const calls: Array<{ command: string; args: string[] }> = [];
        const runner: CommandRunner = async (command, args) => {
            calls.push({ command, args });
            await new Promise(resolve => setTimeout(resolve, 10));

            if (args.includes('--json')) {
                return {
                    stdout: JSON.stringify({
                        proxy: 'http://proxy.example.com:8080',
                        'https-proxy': 'http://proxy.example.com:8080',
                        noproxy: ['localhost', '127.0.0.1'],
                        registry: 'https://registry.npmjs.org/'
                    }),
                    stderr: ''
                };
            }

            return { stdout: '', stderr: '' };
        };
        const diagnostics = new ProxyRuntimeDiagnostics(
            createContext(),
            async () => ({ mode: ProxyMode.Off } as ProxyState),
            { commandRunner: runner }
        );

        try {
            const reports = await Promise.all([
                diagnostics.run({ bypassSlowCache: true }),
                diagnostics.run({ bypassSlowCache: true })
            ]);

            const npmCalls = calls.filter(call =>
                call.command.toLowerCase().endsWith('npm') ||
                call.command.toLowerCase().endsWith('npm.cmd') ||
                call.command.toLowerCase().endsWith('npm-cli.js') ||
                call.args.includes('npm') ||
                call.args.some(arg => /(?:^|[/\\])npm-cli\.js$/i.test(arg))
            );
            assert.strictEqual(npmCalls.length, 1);
            assert.deepStrictEqual(reports[0].observations.npm, {
                proxy: 'http://proxy.example.com:8080',
                httpsProxy: 'http://proxy.example.com:8080',
                noproxy: 'localhost,127.0.0.1',
                registry: 'https://registry.npmjs.org/',
                // A successful read says so, as the git observation does (#93).
                readFailed: false
            });
            assert.deepStrictEqual(reports[1].observations.npm, reports[0].observations.npm);
        } finally {
            restoreConfig();
        }
    });

    test('terminal observation reports ownedVars and maskedVars without treating empty NO_PROXY as no proxy', async () => {
        const restoreConfig = stubOtakProxyConfiguration();
        const collection = new Map<string, { type: number; value: string; options: object }>([
            ['HTTP_PROXY', { type: 1, value: '', options: {} }],
            ['HTTPS_PROXY', { type: 1, value: '', options: {} }],
            ['NO_PROXY', { type: 1, value: '', options: {} }]
        ]);
        Object.assign(collection, {
            persistent: true,
            description: 'Managed by otak-proxy for newly created terminals.'
        });
        const diagnostics = new ProxyRuntimeDiagnostics(
            {
                extension: { extensionKind: vscode.ExtensionKind.Workspace },
                environmentVariableCollection: collection
            } as unknown as vscode.ExtensionContext,
            async () => ({ mode: ProxyMode.Off } as ProxyState),
            { commandRunner: async () => ({ stdout: '', stderr: '' }) }
        );

        try {
            const report = await diagnostics.run({ bypassSlowCache: true });
            const terminal = report.observations.terminal as {
                ownedVars: string[];
                maskedVars: string[];
                mutators: Record<string, { value: string }>;
            };
            // The report sorts names by code unit (Array#sort), so "S" (0x53) comes
            // before "_" (0x5F) and HTTPS_PROXY precedes HTTP_PROXY.
            assert.deepStrictEqual(terminal.ownedVars, ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY']);
            assert.deepStrictEqual(terminal.maskedVars, ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY']);
            assert.strictEqual(terminal.mutators.NO_PROXY.value, '');
            assert.ok(!('noProxyConfigured' in terminal));
        } finally {
            restoreConfig();
        }
    });

    test('a fresh residual turns a recorded success into partial and separates desired Off from convergence (#78)', async () => {
        const restoreConfig = stubOtakProxyConfiguration();
        const runner: CommandRunner = async (command, args) => {
            if (command === 'git' && args.join(' ') === 'config --global --get http.proxy') {
                return { stdout: 'http://stale.example.com:3128\n', stderr: '' };
            }
            if (args.includes('--json')) {
                return { stdout: JSON.stringify({ registry: 'https://registry.npmjs.org/' }), stderr: '' };
            }
            return { stdout: '', stderr: '' };
        };
        const diagnostics = new ProxyRuntimeDiagnostics(
            createContext(),
            async () => ({
                mode: ProxyMode.Off,
                gitConfigured: false,
                targetOutcomes: { git: 'cleared', vscode: 'cleared', npm: 'cleared', terminalEnv: 'cleared' }
            } as ProxyState),
            { commandRunner: runner }
        );

        try {
            const report = await diagnostics.run({ bypassSlowCache: true });
            assert.ok(report.issues.some(issue =>
                issue.id === 'git.managedProxyResidual' && issue.impact === 'blocksConvergence'
            ));
            assert.strictEqual(report.recordedRuntimeState, 'applied', 'what the last apply recorded');
            assert.strictEqual(report.runtimeState, 'partial', 'stored success must not outvote the fresh blocker');
            assert.deepStrictEqual(report.desired, { mode: ProxyMode.Off, proxyEnabled: false });
            assert.strictEqual(report.converged, false);
        } finally {
            restoreConfig();
        }
    });

    test('a recorded failed target is not converged even without a fresh blocker (#78)', async () => {
        const restoreConfig = stubOtakProxyConfiguration();
        const diagnostics = new ProxyRuntimeDiagnostics(
            createContext(),
            async () => ({
                mode: ProxyMode.Auto,
                autoProxyUrl: 'http://proxy.example.com:8080',
                targetOutcomes: { git: 'failed' }
            } as ProxyState),
            { commandRunner: async () => ({ stdout: '', stderr: '' }) }
        );

        try {
            const report = await diagnostics.run({ bypassSlowCache: true });
            assert.ok(
                !report.issues.some(issue => issue.impact === 'blocksConvergence'),
                'precondition: the failed write leaves nothing for this run to compare against'
            );
            assert.notStrictEqual(report.runtimeState, 'applied');
            assert.strictEqual(report.converged, false);
        } finally {
            restoreConfig();
        }
    });

    test('reports applyBlocked untrustedWorkspace without leaking proxy credentials', async () => {
        const restoreConfig = stubOtakProxyConfiguration();
        const restoreTrust = (() => {
            const descriptor = Object.getOwnPropertyDescriptor(vscode.workspace, 'isTrusted');
            Object.defineProperty(vscode.workspace, 'isTrusted', {
                configurable: true,
                get: () => false
            });
            return () => {
                if (descriptor) {
                    Object.defineProperty(vscode.workspace, 'isTrusted', descriptor);
                } else {
                    delete (vscode.workspace as { isTrusted?: boolean }).isTrusted;
                }
            };
        })();
        const diagnostics = new ProxyRuntimeDiagnostics(
            createContext(),
            async () => ({
                mode: ProxyMode.Auto,
                autoProxyUrl: 'http://alice:s3cr3t@proxy.example.com:8080',
                applyBlocked: 'untrustedWorkspace',
                lastError: 'Proxy settings were not changed because the workspace is untrusted.'
            } as ProxyState)
        );

        try {
            const report = await diagnostics.run({ bypassSlowCache: true });
            const serialized = JSON.stringify(report);
            assert.strictEqual(report.observations.applyBlocked, 'untrustedWorkspace');
            assert.ok(report.issues.some(issue => issue.evidence.applyBlocked === 'untrustedWorkspace'));
            assert.notStrictEqual(report.runtimeState, 'applied');
            assert.strictEqual(report.converged, false);
            assert.ok(!serialized.includes('s3cr3t'));
        } finally {
            restoreTrust();
            restoreConfig();
        }
    });

    test('exposes canaryHost, failureKind, and proxyEndpointOk from the last test', async () => {
        const restoreConfig = stubOtakProxyConfiguration();
        const runner: CommandRunner = async (_command, args) => {
            if (args.includes('--json')) {
                return { stdout: '{}', stderr: '' };
            }
            return { stdout: '', stderr: '' };
        };
        const diagnostics = new ProxyRuntimeDiagnostics(
            createContext(),
            async () => ({
                mode: ProxyMode.Auto,
                lastTestResult: {
                    success: false,
                    testUrls: ['https://www.github.com'],
                    errors: [{ url: 'https://www.github.com', message: 'Proxy CONNECT failed with status 407' }],
                    failureKind: 'authRequired',
                    proxyEndpointOk: true,
                    canaryHost: 'www.github.com'
                }
            } as ProxyState),
            { commandRunner: runner }
        );

        try {
            const report = await diagnostics.run({ bypassSlowCache: true });
            assert.deepStrictEqual(report.observations.connectionTest, {
                canaryHost: 'www.github.com',
                failureKind: 'authRequired',
                proxyEndpointOk: true
            });
        } finally {
            restoreConfig();
        }
    });
});
