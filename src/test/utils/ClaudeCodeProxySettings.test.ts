import * as assert from 'assert';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    ClaudeCodeSettings, claudeCodeSettingsFile, effectiveClaudeCodeProxy, proxyEnvSnippet, readClaudeCodeSettings
} from '../../utils/ClaudeCodeProxySettings';

const PROXY = 'http://proxy.office.example:8080';
const LAB = 'http://proxy.lab.example:3128';

suite('ClaudeCodeProxySettings (#183)', () => {
    let directory: string;
    let file: string;

    const settingsFor = async (text: string): Promise<ClaudeCodeSettings> => {
        await fs.writeFile(file, text, 'utf8');
        return readClaudeCodeSettings(file);
    };

    setup(async () => {
        directory = await fs.mkdtemp(path.join(os.tmpdir(), 'otak-claude-settings-'));
        file = path.join(directory, 'settings.json');
    });
    teardown(() => fs.rm(directory, { recursive: true, force: true }));

    test('finds the settings file, also under CLAUDE_CONFIG_DIR', () => {
        assert.strictEqual(claudeCodeSettingsFile([{}, {}], directory), path.join(directory, '.claude', 'settings.json'));
        assert.strictEqual(claudeCodeSettingsFile([{ CLAUDE_CONFIG_DIR: 'other' }, { CLAUDE_CONFIG_DIR: directory }, {}], 'unused'), file);
        assert.strictEqual(claudeCodeSettingsFile([{ CLAUDE_CONFIG_DIR: '' }], directory), path.join(directory, '.claude', 'settings.json'));
    });

    suite('the proxy Claude Code uses', () => {
        const proxyOf = (layers: Record<string, string | undefined>[], platform: NodeJS.Platform = 'linux') =>
            effectiveClaudeCodeProxy(layers, platform);

        test('a later layer wins, and an empty value turns an inherited proxy off', () => {
            assert.strictEqual(proxyOf([{ HTTPS_PROXY: PROXY }, {}]), `${PROXY}/`);
            assert.strictEqual(proxyOf([{ HTTPS_PROXY: PROXY }, { HTTPS_PROXY: LAB }]), `${LAB}/`);
            assert.strictEqual(proxyOf([{ HTTP_PROXY: PROXY, HTTPS_PROXY: PROXY }, { HTTP_PROXY: '', HTTPS_PROXY: '' }]), '');
            assert.strictEqual(proxyOf([]), '');
        });

        test('prefers the HTTPS variable, then lower case, as Claude Code does', () => {
            assert.strictEqual(proxyOf([{ HTTP_PROXY: PROXY }]), `${PROXY}/`);
            assert.strictEqual(proxyOf([{ http_proxy: PROXY, HTTPS_PROXY: LAB }]), `${LAB}/`);
            assert.strictEqual(proxyOf([{ https_proxy: PROXY }, { HTTPS_PROXY: LAB }]), `${PROXY}/`);
        });

        test('on Windows a name has one value whatever its case', () => {
            assert.strictEqual(proxyOf([{ https_proxy: PROXY }, { HTTPS_PROXY: LAB }], 'win32'), `${LAB}/`);
        });

        test('never contains credentials', () => {
            assert.strictEqual(proxyOf([{ HTTPS_PROXY: 'http://user:secret@proxy.office.example:8080' }]), `${PROXY}/`);
        });
    });

    test('reads only text values of env, and survives any other file', async () => {
        assert.deepStrictEqual((await settingsFor('{"env":{"HTTPS_PROXY":"a","N":1,"X":null}}')).env, { HTTPS_PROXY: 'a' });
        for (const text of ['', '{', '[]', 'null', '1', '{"env":[]}', '{"env":"x"}', '{"env":null}']) {
            assert.deepStrictEqual((await settingsFor(text)).env, {}, text);
        }
        const missing = await readClaudeCodeSettings(path.join(directory, 'missing', 'settings.json'));
        assert.deepStrictEqual([missing.exists, missing.env], [false, {}]);
        assert.deepStrictEqual((await settingsFor('\uFEFF{"env":{"A":"b"}}')).env, { A: 'b' });
    });

    suite('the values to paste', () => {
        const snippet = (settings: ClaudeCodeSettings, httpUrl = PROXY, httpsUrl = LAB, inherited: Record<string, string> = {}) =>
            proxyEnvSnippet({ httpUrl, httpsUrl, settings, layers: [inherited, settings.env], platform: 'linux' });
        const expected = { HTTP_PROXY: PROXY, HTTPS_PROXY: LAB, NO_PROXY: 'localhost,127.0.0.1,::1' };

        test('make a complete file when there is none or it is empty', async () => {
            const missing = await readClaudeCodeSettings(path.join(directory, 'missing.json'));
            assert.deepStrictEqual(JSON.parse(snippet(missing)), { env: expected });
            assert.deepStrictEqual(JSON.parse(snippet(await settingsFor(' \n'))), { env: expected });
        });

        test('fit right after the opening brace of the file, or of env', async () => {
            const cases: [text: string, opening: string][] = [
                ['{}', '{'],
                ['{"model":"x"}', '{'],
                ['{"env":{}}', '{"env":{'],
                ['{"env":{"N":1}}', '{"env":{'],
                ['{"env":{"A":"b"},"model":"x"}', '{"env":{']
            ];
            for (const [text, opening] of cases) {
                const before = JSON.parse(text) as { env?: object };
                const values = snippet(await settingsFor(text));
                const result = JSON.parse(text.replace(opening, () => opening + values)) as { env: object };
                assert.deepStrictEqual(result, { ...before, env: { ...expected, ...before.env } }, text);
            }
        });

        test('Off is written as empty values, because a missing one leaves a running session on the old proxy', async () => {
            assert.deepStrictEqual(JSON.parse(`{${snippet(await settingsFor('{}'), '', '')}}`),
                { env: { HTTP_PROXY: '', HTTPS_PROXY: '' } });
        });

        test('keep a NO_PROXY that is already set', async () => {
            const env = (JSON.parse(`{${snippet(await settingsFor('{}'), PROXY, LAB, { no_proxy: 'intranet' })}}`) as { env: object }).env;
            assert.deepStrictEqual(env, { HTTP_PROXY: PROXY, HTTPS_PROXY: LAB });
        });

        test('also set the lower-case names where those would win', async () => {
            const env = (JSON.parse(`{${snippet(await settingsFor('{}'), PROXY, LAB, { https_proxy: 'x' })}}`) as { env: object }).env;
            assert.deepStrictEqual(env, { ...expected, https_proxy: LAB });
        });

        test('have a placeholder instead of the user name and password', async () => {
            const text = snippet(await settingsFor('{}'), 'http://user:p%40ss@proxy.office.example:8080', 'http://user:p%40ss@[2001:db8::1]:8080');
            assert.ok(!/user:|p%40ss|p@ss/.test(text), 'credentials were copied');
            const { env } = JSON.parse(`{${text}}`) as { env: Record<string, string> };
            assert.strictEqual(env.HTTP_PROXY, 'http://USER:PASSWORD@proxy.office.example:8080');
            assert.strictEqual(env.HTTPS_PROXY, 'http://USER:PASSWORD@[2001:db8::1]:8080');
        });
    });
});
