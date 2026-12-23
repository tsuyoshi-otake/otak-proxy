import * as assert from 'assert';
import { AppliedPlanTracker } from '../../core/AppliedPlanTracker';
import { ProxyApplyOptions } from '../../core/ProxyApplierTypes';
import { ProxyMode, ProxyState, stateRevision } from '../../core/types';
import { runProxyApplyAttempt } from '../../remediation/ProxyApplyAttempt';
import { UNRESOLVED_LOCAL_CREDENTIAL_ERROR, withStoredCredentials } from '../../utils/ProxyStateSanitizer';

const BARE = 'http://proxy.corp.test:8080';
const BARE_PUBLIC = 'http://proxy.corp.test:8080/';
const WITH_CREDENTIALS = 'http://alice:s3cret@proxy.corp.test:8080';
const SECURE = 'http://secure.corp.test:8443';
const SECURE_PUBLIC = 'http://secure.corp.test:8443/';

/**
 * A caller applies the URL it detected or tested, which has no credentials.
 * The attempt completes the plan from the state it read, before consent, so
 * everything after that point judges and writes one plan (#180).
 */
suite('runProxyApplyAttempt stored credentials (#180)', () => {
    async function attempt(state: ProxyState, url: string, enabled = true, options?: ProxyApplyOptions) {
        let stored: ProxyState = { revision: 1, ...state };
        const judged: Array<{ url: string; httpUrl?: string; httpsUrl?: string; bypass?: string }> = [];
        const tracker = new AppliedPlanTracker();
        const result = await runProxyApplyAttempt(
            {
                getState: async () => ({ ...stored }),
                saveState: async next => { stored = { ...next }; },
                commitState: async (expected, next) => {
                    assert.strictEqual(stateRevision(stored), expected);
                    stored = { ...next, revision: expected + 1 };
                    return { kind: 'committed', revision: expected + 1, state: { ...stored } };
                }
            },
            async () => { throw new Error('the service stand-in does not apply'); },
            {
                applyWithSafety: async (judgedUrl: string, _enabled: boolean, plan: ProxyApplyOptions) => {
                    judged.push({ url: judgedUrl, httpUrl: plan.httpUrl, httpsUrl: plan.httpsUrl, bypass: plan.bypass });
                    return {
                        success: true,
                        applyResult: { success: true, enabled, proxyUrl: judgedUrl, results: {}, errors: [] },
                        outcome: {}
                    };
                },
                startCredentialConsentPrompt: () => assert.fail('no prompt expected')
            } as never,
            url,
            enabled,
            'autoDetection',
            options,
            tracker
        );
        return { result, judged, stored: () => stored, applied: tracker.lastAppliedPlan() };
    }

    const requiring = (...urls: string[]): Partial<ProxyState> => ({ requiresAuth: true, authRequiredProxyUrls: urls });

    test('consent judges the URL with the stored credentials, and the record names what was written', async () => {
        const run = await attempt(
            { mode: ProxyMode.Auto, autoProxyUrl: WITH_CREDENTIALS, ...requiring(BARE_PUBLIC) }, BARE
        );

        assert.strictEqual(run.result.success, true);
        assert.deepStrictEqual(run.judged.map(plan => plan.url), [WITH_CREDENTIALS]);
        assert.strictEqual(run.applied?.url, WITH_CREDENTIALS);
        assert.strictEqual(run.stored().lastError, undefined);
    });

    test('an explicit per-scheme plan is completed per address and keeps its bypass', async () => {
        const run = await attempt(
            { mode: ProxyMode.Auto, manualProxyUrl: WITH_CREDENTIALS, ...requiring(BARE_PUBLIC) },
            SECURE,
            true,
            { kind: 'perSchemeProxy', httpUrl: SECURE, httpsUrl: BARE, bypass: 'localhost' }
        );

        assert.deepStrictEqual(run.judged, [
            { url: SECURE, httpUrl: SECURE, httpsUrl: WITH_CREDENTIALS, bypass: 'localhost' }
        ]);
        assert.strictEqual(run.applied?.plan.httpsUrl, WITH_CREDENTIALS);
    });

    test('one address without available credentials still refuses the whole plan', async () => {
        const run = await attempt(
            { mode: ProxyMode.Auto, manualProxyUrl: WITH_CREDENTIALS, ...requiring(BARE_PUBLIC, SECURE_PUBLIC) },
            BARE,
            true,
            { kind: 'perSchemeProxy', httpUrl: BARE, httpsUrl: SECURE }
        );

        assert.strictEqual(run.result.success, false);
        assert.deepStrictEqual(run.judged, [], 'nothing reaches consent or the writers');
        assert.strictEqual(run.stored().lastError, UNRESOLVED_LOCAL_CREDENTIAL_ERROR);
        assert.strictEqual(run.applied, undefined);
    });

    test('an address the plan already covers is written as planned', async () => {
        // The live same-host split: only the HTTPS URL carries the credentials (#108).
        const run = await attempt(
            { mode: ProxyMode.Auto, autoHttpsProxyUrl: WITH_CREDENTIALS, ...requiring(BARE_PUBLIC) },
            BARE,
            true,
            { kind: 'perSchemeProxy', httpUrl: BARE, httpsUrl: WITH_CREDENTIALS }
        );

        assert.deepStrictEqual(run.judged.map(({ url, httpUrl, httpsUrl }) => ({ url, httpUrl, httpsUrl })), [
            { url: BARE, httpUrl: BARE, httpsUrl: WITH_CREDENTIALS }
        ]);
    });

    test('a disable keeps the URL it was given', async () => {
        const run = await attempt(
            { mode: ProxyMode.Auto, autoProxyUrl: WITH_CREDENTIALS, ...requiring(BARE_PUBLIC) }, BARE, false
        );

        assert.deepStrictEqual(run.judged.map(plan => plan.url), [BARE]);
    });

    suite('withStoredCredentials', () => {
        const state = (fields: Partial<ProxyState>): ProxyState => ({ mode: ProxyMode.Auto, ...fields });
        const cases: Array<[string, string, Partial<ProxyState>, string]> = [
            ['another spelling of the address', 'http://PROXY.corp.test:8080/', { autoProxyUrl: WITH_CREDENTIALS }, WITH_CREDENTIALS],
            ['a default port written out', 'http://p.test:80', { fallbackProxyUrl: 'http://u:p@p.test' }, 'http://u:p@p.test'],
            ['its own credentials win', 'http://bob:pw@proxy.corp.test:8080', { autoProxyUrl: WITH_CREDENTIALS }, 'http://bob:pw@proxy.corp.test:8080'],
            ['another port is another address', 'http://proxy.corp.test:8081', { autoProxyUrl: WITH_CREDENTIALS }, 'http://proxy.corp.test:8081'],
            ['another scheme is another address', 'https://proxy.corp.test:8080', { autoProxyUrl: WITH_CREDENTIALS }, 'https://proxy.corp.test:8080'],
            ['reserved characters survive', BARE, { autoProxyUrl: 'http://a%40b:p%25%2Fq@proxy.corp.test:8080' }, 'http://a%40b:p%25%2Fq@proxy.corp.test:8080'],
            ['a user name alone', BARE, { lastSystemProxyUrl: 'http://token@proxy.corp.test:8080' }, 'http://token@proxy.corp.test:8080'],
            ['the manual URL comes first', BARE, {
                autoProxyUrl: WITH_CREDENTIALS, manualProxyUrl: 'http://alice:newer@proxy.corp.test:8080'
            }, 'http://alice:newer@proxy.corp.test:8080'],
            ['text that is no URL', 'not a url', { autoProxyUrl: WITH_CREDENTIALS }, 'not a url'],
            ['a stored value that is no URL', BARE, { autoProxyUrl: 'http://u:p@' }, BARE]
        ];
        for (const [name, url, fields, expected] of cases) {
            test(name, () => {
                assert.strictEqual(withStoredCredentials(url, state(fields)), expected);
            });
        }
    });
});
