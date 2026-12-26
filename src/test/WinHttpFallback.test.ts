import * as assert from 'assert';
import { detectWindowsProxy } from '../config/PlatformProxyDetection';
import { WindowsProxyDiagnostics, type CommandRunner } from '../diagnostics/WindowsProxyDiagnostics';

function output(stdout: string) {
    return { stdout, stderr: '' };
}

suite('WinHTTP fallback and diagnostics (#192)', () => {
    for (const source of ['WinINet', 'WinHTTP']) {
        const runnerFor = (server: string): CommandRunner => async (command, args) => {
            if (source === 'WinINet') {
                assert.strictEqual(command, 'reg');
                assert.match(args[1], /^HKCU/);
                return output('ProxyEnable REG_DWORD 0x1\nProxyServer REG_SZ ' + server);
            }
            return output(command === 'netsh' ? 'Proxy Server(s) : ' + server : '');
        };

        test(`${source} keeps equals signs in credentials and removes them in diagnostics (#193)`, async () => {
            for (const server of ['user:pa=ss@proxy.example:8080', 'http://user:pa=ss@proxy.example:8080']) {
                const runner = runnerFor(server);
                const result = await detectWindowsProxy(runner);
                assert.strictEqual(result.proxyUrl, 'http://user:pa=ss@proxy.example:8080');
                const observation = await new WindowsProxyDiagnostics(runner, 'win32').observe();
                assert.doesNotMatch(JSON.stringify(observation), /user:|pa=ss/);
                assert.match(JSON.stringify(observation), /proxy\.example:8080/);
            }
            const split = await detectWindowsProxy(runnerFor('http=one.example;https=user:pa=ss@two.example:8443'));
            assert.strictEqual(split.httpsUrl, 'http://user:pa=ss@two.example:8443');
        });

        test(`${source} never applies a partial route to the other protocol (#193)`, async () => {
            for (const value of [
                'http=one.example:8080', 'https=two.example:8443', 'socks=other.example:1080',
                'http=one.example:8080;htps=two.example:8443', 'http=one.example;https=two.example:99999'
            ]) {
                assert.strictEqual((await detectWindowsProxy(runnerFor(value))).kind, 'unknown', value);
            }
        });
    }

    for (const [label, settings, expected] of [
        ['active WinINET', 'ProxyEnable REG_DWORD 0x1\r\nProxyServer REG_SZ inet.example:8080', 'singleProxy'],
        ['PAC', 'AutoConfigURL REG_SZ http://pac.example/proxy.pac', 'pac'],
        ['WPAD', 'AutoDetect REG_DWORD 0x1', 'wpad'],
        ['incomplete WinINET', 'ProxyEnable REG_DWORD 0x1', 'unknown'],
        ['denied WinINET', '', 'unknown']
    ]) {
        test(`${label} does not consult WinHTTP`, async () => {
            const calls: string[][] = [];
            const result = await detectWindowsProxy(async (command, args) => {
                calls.push([command, ...args]);
                if (!settings) {
                    throw new Error('Access is denied');
                }
                return output(settings);
            });
            assert.strictEqual(result.kind, expected);
            assert.strictEqual(calls.length, 1);
            assert.deepStrictEqual(calls[0].slice(0, 2), ['reg', 'query']);
            assert.match(calls[0][2], /^HKCU/);
        });
    }

    test('missing user key permits the netsh fallback with credentials and no bypass', async () => {
        const calls: string[][] = [];
        const detected = await detectWindowsProxy(async (command, args) => {
            calls.push([command, ...args]);
            if (command === 'reg') {
                throw new Error('The system was unable to find the specified registry key or value.');
            }
            return output('Proxy Server(s) : user:secret@only.example:8080\r\nBypass List : (none)');
        });
        assert.deepStrictEqual(calls.map(call => call[0]), ['reg', 'reg', 'netsh']);
        assert.deepStrictEqual(calls[2], ['netsh', 'winhttp', 'show', 'proxy']);
        assert.strictEqual(detected.proxyUrl, 'http://user:secret@only.example:8080');
        assert.strictEqual(detected.kind, 'singleProxy');
        assert.strictEqual(detected.bypass, undefined);
    });

    for (const [label, text] of [
        ['unavailable', undefined],
        ['unrecognized', 'unknown output'],
        ['malformed proxy', 'Proxy Server(s) : proxy.example:99999'],
        ['incomplete split', 'Proxy Server(s) : http=one.example:8080;https=two.example:99999'],
        ['empty endpoint', 'Proxy Server(s) : http=one.example:8080;https='],
        ['malformed userinfo', 'Proxy Server(s) : private token@only.example:8080'],
        ['blank proxy', 'Proxy Server(s) : \r\nBypass List : example:80']
    ]) {
        test(`${label} WinHTTP is unknown and emits one non-retrying diagnostic`, async () => {
            const runner: CommandRunner = async (command, args) => {
                if (command === 'reg') {
                    return output(args.includes('WinHttpSettings') ? 'WinHttpSettings REG_BINARY 2800' : '');
                }
                if (text === undefined) {
                    throw new Error('netsh failed');
                }
                return output(text);
            };
            const result = await detectWindowsProxy(runner);
            assert.strictEqual(result.kind, 'unknown');
            assert.strictEqual(result.proxyUrl, null);
            const diagnostics = new WindowsProxyDiagnostics(runner, 'win32');
            const issues = diagnostics.toIssues(await diagnostics.observe(), true);
            assert.deepStrictEqual(issues.map(issue => issue.id), [
                text === undefined ? 'windows.winhttp.unavailable' : 'windows.winhttp.parseUnavailable'
            ]);
            assert.strictEqual(issues[0].autoAction, 'none');
            assert.strictEqual(issues[0].impact, 'informational');
        });
    }

    test('WinINet never caches fragments of malformed userinfo or PAC and bypass credentials (#193)', async () => {
        const runner: CommandRunner = async (command, args) => {
            if (command === 'netsh') {
                return output('Proxy Server(s) : proxy.example:8080\nBypass List : privateMarker@ignored.example');
            }
            const field = args.at(-1);
            const value = field === 'ProxyServer' ? 'privateMarker token@proxy.example:8080'
                : field === 'AutoConfigURL' ? 'https://privateMarker@pac.example/config.pac'
                    : field === 'ProxyOverride' ? 'privateMarker@bypass.example' : undefined;
            return output(value ? field + ' REG_SZ ' + value : '');
        };
        const diagnostics = new WindowsProxyDiagnostics(runner, 'win32');
        const observation = await diagnostics.observe();
        assert.strictEqual(observation.winInetProxyServer, '<redacted>');
        assert.strictEqual(observation.winHttpBypass, '<redacted>');
        assert.doesNotMatch(JSON.stringify(observation), /privateMarker/);
        assert.ok(diagnostics.toIssues(observation).some(issue => issue.id === 'windows.wininet.pac'));
    });

    test('diagnostics remove scheme-less tokens before caching, preserving comparable addresses', async () => {
        const runner: CommandRunner = async (command, args) => {
            if (command === 'netsh') {
                return output('Proxy Server(s) : http=token-one@a.example:8080;https=token-two@b.example:8443');
            }
            if (args.includes('ProxyEnable')) {
                return output('ProxyEnable REG_DWORD 0x1');
            }
            return output('ProxyServer REG_SZ http=a.example:8080;https=other:password@b.example:8443');
        };
        const diagnostics = new WindowsProxyDiagnostics(runner, 'win32');
        const observation = await diagnostics.observe();
        assert.doesNotMatch(JSON.stringify(observation), /token-|password|other:/);
        assert.match(observation.winHttpProxy ?? '', /a\.example:8080/);
        assert.match(observation.winHttpProxy ?? '', /b\.example:8443/);
        assert.deepStrictEqual(diagnostics.toIssues(observation), []);
    });

    test('compares both routes and bypass sets without reporting credentials or cosmetic changes', () => {
        const diagnostics = new WindowsProxyDiagnostics(undefined, 'win32');
        const observation = {
            winHttpParseStatus: 'parsed' as const,
            winHttpProxy: 'http=proxy.example:80;https=user:secret@two.example:8443',
            winInetProxyEnable: true,
            winInetProxyServer: 'https=TWO.example:8443;http=http://PROXY.EXAMPLE/',
            winHttpBypass: '<local>;*.example',
            winInetProxyOverride: '*.EXAMPLE;<local>;*.example'
        };
        assert.deepStrictEqual(diagnostics.toIssues(observation), []);
        for (const change of [
            { winInetProxyServer: 'http=proxy.example:80;https=other.example:8443' },
            { winInetProxyServer: 'http=other.example:80;https=two.example:8443' },
            { winInetProxyOverride: '<local>' }
        ]) {
            const issues = diagnostics.toIssues({ ...observation, ...change });
            assert.deepStrictEqual(issues.map(issue => issue.id), ['windows.winhttp.mismatch']);
            assert.strictEqual(issues[0].impact, 'advisoryResidualRisk');
            assert.strictEqual(issues[0].autoAction, 'none');
            assert.doesNotMatch(JSON.stringify(issues), /secret|user:|example/);
        }
        const residual = diagnostics.toIssues({ ...observation, winInetProxyEnable: false }, true);
        assert.deepStrictEqual(residual.map(issue => issue.id), ['windows.winhttp.residual']);
        assert.strictEqual(residual[0].autoAction, 'none');
        assert.deepStrictEqual(diagnostics.toIssues({ winHttpParseStatus: 'parsed', winHttpProxy: null }, true), []);
    });
});
