import * as sinon from 'sinon';
import * as AutoProxyConnectionTest from '../utils/AutoProxyConnectionTest';

/**
 * Runs every automatic connection test (#150) with the given options in place
 * of the production backoff: `{ sleep: async () => {} }` keeps the retests but
 * skips their waits, `{ retestDelaysMs: [] }` tests once. A `sleep` that does
 * work stands for the time between two attempts, e.g. a proxy that starts on
 * a refused port. The stub goes on the defining module, so the tester and the
 * toggle, which call it through that module's exports, both see it.
 */
export function stubAutoConnectionTestOptions(
    sandbox: sinon.SinonSandbox,
    options: AutoProxyConnectionTest.AutoConnectionTestOptions
): sinon.SinonStub {
    const real = AutoProxyConnectionTest.testProxyConnectionAuto;
    return sandbox.stub(AutoProxyConnectionTest, 'testProxyConnectionAuto').callsFake(
        (proxyUrl: string, callerOptions?: AutoProxyConnectionTest.AutoConnectionTestOptions) =>
            real(proxyUrl, { ...callerOptions, ...options })
    );
}
