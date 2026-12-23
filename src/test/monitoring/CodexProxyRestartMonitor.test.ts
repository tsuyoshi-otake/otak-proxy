import * as assert from 'assert';
import * as sinon from 'sinon';
import { CodexProxyRestartMonitor } from '../../monitoring/CodexProxyRestartMonitor';
import { PROXY_SETTLE_MS } from '../../monitoring/SettledRouteCheck';

const OFFICE = 'http://proxy.office.example:8080';
const LAB = 'http://proxy.lab.example:3128';

/** What the windows of one user share: the recorded route and the Codex server. */
class Machine {
    route: string | undefined;
    serverRunning = true;
    probes = 0;
    probe: () => Promise<boolean> = async () => this.serverRunning;
    saved: () => void = () => undefined;
}

class Window {
    proxy = '';
    codexActive = true;
    focused = true;
    canNotify = true;
    reloads = 0;
    restarts = 0;
    readonly monitor: CodexProxyRestartMonitor;

    constructor(readonly machine: Machine, initial: Partial<Pick<Window, 'proxy' | 'focused'>> = {}) {
        Object.assign(this, initial);
        this.monitor = new CodexProxyRestartMonitor({
            readWindowProxy: () => this.proxy,
            isCodexExtensionActive: () => this.codexActive,
            isCodexServerRunning: async () => {
                machine.probes++;
                return machine.probe();
            },
            loadCheckedRoute: async () => machine.route,
            saveCheckedRoute: async route => { machine.route = route; machine.saved(); },
            canNotify: () => this.canNotify,
            isFocused: () => this.focused,
            notifyWindowReload: () => { this.reloads++; },
            notifyServerRestart: () => { this.restarts++; }
        });
    }

    setProxy(value: string): void {
        this.proxy = value;
        this.monitor.windowProxyChanged();
    }

    focus(): void {
        this.focused = true;
        this.monitor.focusGained();
    }
}

suite('CodexProxyRestartMonitor (#181)', () => {
    let clock: sinon.SinonFakeTimers;
    let machine: Machine;
    let windows: Window[];

    const open = (initial?: ConstructorParameters<typeof Window>[1]): Window => {
        const window = new Window(machine, initial);
        windows.push(window);
        return window;
    };
    const settle = () => clock.tickAsync(PROXY_SETTLE_MS);

    setup(() => {
        clock = sinon.useFakeTimers();
        machine = new Machine();
        windows = [];
    });
    teardown(() => {
        windows.forEach(window => window.monitor.dispose());
        clock.restore();
    });

    suite('Codex extension of this window', () => {
        test('asks once to reload when http.proxy changed after the window started', async () => {
            const window = open();
            window.setProxy(OFFICE);
            assert.strictEqual(window.reloads, 0, 'waits for the value to settle');
            await settle();
            assert.strictEqual(window.reloads, 1);
            window.setProxy(OFFICE);
            await settle();
            assert.strictEqual(window.reloads, 1, 'the same value is not a new change');
        });

        test('asks again for another value, and after the value had gone back', async () => {
            const window = open({ proxy: OFFICE });
            window.setProxy('');
            await settle();
            window.setProxy(LAB);
            await settle();
            assert.strictEqual(window.reloads, 2);
            window.setProxy(OFFICE);
            await settle();
            assert.strictEqual(window.reloads, 2, 'the value Codex started with needs no reload');
            window.setProxy(LAB);
            await settle();
            assert.strictEqual(window.reloads, 3);
        });

        test('stays silent when the value only flips and returns', async () => {
            const window = open({ proxy: OFFICE });
            window.setProxy('');
            await clock.tickAsync(PROXY_SETTLE_MS - 1);
            window.setProxy(OFFICE);
            await settle();
            assert.strictEqual(window.reloads, 0);
        });

        test('stays silent without a running Codex extension, which will read the new value itself', async () => {
            const window = open();
            window.codexActive = false;
            window.setProxy(OFFICE);
            await settle();
            window.codexActive = true;
            window.setProxy(OFFICE);
            await settle();
            assert.strictEqual(window.reloads, 0);
            window.setProxy('');
            await settle();
            assert.strictEqual(window.reloads, 1);
        });

        test('stays silent with notifications off and after dispose', async () => {
            const window = open();
            window.canNotify = false;
            window.setProxy(OFFICE);
            await settle();
            window.canNotify = true;
            window.setProxy(LAB);
            window.monitor.dispose();
            window.setProxy(LAB);
            await settle();
            assert.strictEqual(window.reloads, 0);
        });
    });

    suite('Codex background server', () => {
        test('asks once to restart when the terminal route changed while the server runs', async () => {
            machine.route = '';
            const window = open();
            window.monitor.terminalRouteWritten(OFFICE);
            await settle();
            assert.strictEqual(window.restarts, 1);
            assert.strictEqual(machine.route, OFFICE);
            window.monitor.terminalRouteWritten(OFFICE);
            await settle();
            assert.deepStrictEqual([window.restarts, machine.probes], [1, 1], 'a re-apply asks nobody');
        });

        test('turning the proxy off is a change too', async () => {
            machine.route = OFFICE;
            const window = open();
            window.monitor.terminalRouteWritten('');
            await settle();
            assert.strictEqual(window.restarts, 1);
        });

        test('stays silent when Codex does not run, and does not report that change later', async () => {
            machine.route = '';
            machine.serverRunning = false;
            const window = open();
            window.monitor.terminalRouteWritten(OFFICE);
            await settle();
            machine.serverRunning = true;
            window.focus();
            window.monitor.terminalRouteWritten(OFFICE);
            await settle();
            assert.deepStrictEqual([window.restarts, machine.route], [0, OFFICE]);
        });

        test('a first route without a record is taken as known', async () => {
            const window = open();
            window.monitor.terminalRouteWritten(OFFICE);
            await settle();
            assert.deepStrictEqual([window.restarts, machine.probes, machine.route], [0, 0, OFFICE]);
        });

        test('a quick Off and On asks nobody', async () => {
            machine.route = OFFICE;
            const window = open();
            window.monitor.terminalRouteWritten('');
            await clock.tickAsync(PROXY_SETTLE_MS - 1);
            window.monitor.terminalRouteWritten(OFFICE);
            await settle();
            assert.deepStrictEqual([window.restarts, machine.probes], [0, 0]);
        });

        test('with several windows only the focused one asks', async () => {
            machine.route = '';
            const focused = open();
            const others = [open({ focused: false }), open({ focused: false })];
            windows.forEach(window => window.monitor.terminalRouteWritten(OFFICE));
            await settle();
            focused.focused = false;
            for (const window of others) {
                window.focus();
                await clock.tickAsync(0);
                window.focused = false;
            }
            assert.deepStrictEqual(windows.map(window => window.restarts), [1, 0, 0]);
            assert.strictEqual(machine.probes, 1);
        });

        test('a change while no window is focused is reported by the next focused window', async () => {
            machine.route = '';
            const first = open({ focused: false });
            const second = open({ focused: false });
            windows.forEach(window => window.monitor.terminalRouteWritten(OFFICE));
            await settle();
            assert.strictEqual(machine.probes, 0, 'nothing runs in the background');
            second.focus();
            await clock.tickAsync(0);
            assert.deepStrictEqual([first.restarts, second.restarts], [0, 1]);
        });

        test('when the focus moves while Codex is being asked, only the window that has it now asks the user', async () => {
            const [left, entered] = [open({ focused: true }), open({ focused: false })];
            machine.route = OFFICE;
            const answers: ((running: boolean) => void)[] = [];
            machine.probe = () => new Promise(resolve => { answers.push(resolve); });
            left.monitor.terminalRouteWritten(LAB);
            entered.monitor.terminalRouteWritten(LAB);
            await settle();
            left.focused = false;
            entered.focus();
            await clock.tickAsync(0);
            assert.strictEqual(answers.length, 2);
            answers.forEach(answer => answer(true));
            await clock.tickAsync(0);
            assert.deepStrictEqual([left.restarts, entered.restarts], [0, 1]);

            left.focus();
            await clock.tickAsync(0);
            assert.strictEqual(left.restarts, 0, 'the other window already told it');
        });

        test('gaining focus does not cut the settling time short', async () => {
            machine.route = OFFICE;
            const window = open({ focused: false });
            window.monitor.terminalRouteWritten('');
            window.focus();
            await clock.tickAsync(0);
            window.monitor.terminalRouteWritten(OFFICE);
            await settle();
            assert.deepStrictEqual([window.restarts, machine.probes], [0, 0]);
        });

        test('a route written while Codex is being asked replaces the running check', async () => {
            machine.route = OFFICE;
            let answer: (running: boolean) => void = () => undefined;
            machine.probe = () => new Promise(resolve => { answer = resolve; });
            const window = open();
            window.monitor.terminalRouteWritten('');
            await settle();
            window.focus();
            window.monitor.terminalRouteWritten(OFFICE);
            answer(true);
            await settle();
            assert.deepStrictEqual([window.restarts, machine.probes, machine.route], [0, 1, OFFICE]);
        });

        test('focus events during a check do not ask Codex again', async () => {
            machine.route = '';
            let answer: (running: boolean) => void = () => undefined;
            machine.probe = () => new Promise(resolve => { answer = resolve; });
            const window = open();
            window.monitor.terminalRouteWritten(OFFICE);
            await settle();
            window.focus();
            window.focus();
            answer(true);
            await clock.tickAsync(0);
            assert.deepStrictEqual([window.restarts, machine.probes], [1, 1]);
        });

        test('with notifications off nothing is started, and the change is not reported later', async () => {
            machine.route = '';
            const window = open();
            window.canNotify = false;
            window.monitor.terminalRouteWritten(OFFICE);
            await settle();
            window.canNotify = true;
            window.focus();
            window.monitor.terminalRouteWritten(OFFICE);
            await settle();
            assert.deepStrictEqual([window.restarts, machine.probes], [0, 0]);
        });

        test('dispose during a check shows nothing and leaves the change for the next window', async () => {
            machine.route = '';
            let answer: (running: boolean) => void = () => undefined;
            machine.probe = () => new Promise(resolve => { answer = resolve; });
            const window = open();
            window.monitor.terminalRouteWritten(OFFICE);
            await settle();
            window.monitor.dispose();
            answer(true);
            await clock.tickAsync(0);
            assert.deepStrictEqual([window.restarts, machine.route], [0, '']);
        });

        test('dispose while the route is being saved shows nothing', async () => {
            machine.route = '';
            const window = open();
            machine.saved = () => window.monitor.dispose();
            window.monitor.terminalRouteWritten(OFFICE);
            await settle();
            assert.deepStrictEqual([window.restarts, machine.route], [0, OFFICE]);
        });
    });
});
