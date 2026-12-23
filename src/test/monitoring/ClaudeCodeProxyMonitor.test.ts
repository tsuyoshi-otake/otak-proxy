import * as assert from 'assert';
import * as sinon from 'sinon';
import { ClaudeCodeProxyMonitor, ClaudeCodeProxyRecord } from '../../monitoring/ClaudeCodeProxyMonitor';
import { PROXY_SETTLE_MS } from '../../monitoring/SettledRouteCheck';

const OFFICE = 'http://proxy.office.example:8080/';
const LAB = 'http://proxy.lab.example:3128/';
const OWN = 'http://own.example:9000/';

/** What the windows of one user share: Claude Code's settings and the record. */
class Machine {
    claudeProxy = '';
    record: ClaudeCodeProxyRecord | undefined;
    reads = 0;
    loads = 0;
    read: () => Promise<string> = async () => this.claudeProxy;
    saved: () => void = () => undefined;
}

class Window {
    active = true;
    focused = true;
    canNotify = true;
    notices = 0;
    readonly monitor: ClaudeCodeProxyMonitor;

    constructor(readonly machine: Machine) {
        this.monitor = new ClaudeCodeProxyMonitor({
            isExtensionActive: () => this.active,
            readProxy: async () => { machine.reads++; return machine.read(); },
            loadRecord: async () => { machine.loads++; return machine.record; },
            saveRecord: async record => { machine.record = record; machine.saved(); },
            canNotify: () => this.canNotify,
            isFocused: () => this.focused,
            notify: () => { this.notices++; }
        });
    }
}

suite('ClaudeCodeProxyMonitor (#183)', () => {
    let clock: sinon.SinonFakeTimers;
    let machine: Machine;
    let windows: Window[];

    const open = (): Window => {
        const window = new Window(machine);
        windows.push(window);
        return window;
    };
    const apply = async (window: Window, route: string): Promise<number> => {
        const before = window.notices;
        window.monitor.terminalRouteWritten(route);
        await clock.tickAsync(PROXY_SETTLE_MS);
        return window.notices - before;
    };

    setup(() => {
        clock = sinon.useFakeTimers();
        machine = new Machine();
        windows = [];
    });
    teardown(() => {
        windows.forEach(window => window.monitor.dispose());
        clock.restore();
    });

    test('tells once that Claude Code has no proxy, and not again when the same proxy is re-applied', async () => {
        const window = open();
        assert.strictEqual(await apply(window, OFFICE), 1);
        assert.strictEqual(await apply(window, OFFICE), 0);
        assert.strictEqual(machine.reads, 1, 'a known route reads no settings');
        window.monitor.focusGained();
        await clock.tickAsync(0);
        assert.strictEqual(machine.loads, 2, 'a handled route is not checked again on focus');
        window.monitor.dispose();
        assert.strictEqual(await apply(open(), OFFICE), 0, 'after a restart');
    });

    test('says nothing when Claude Code already uses the proxy', async () => {
        machine.claudeProxy = OFFICE;
        assert.strictEqual(await apply(open(), OFFICE), 0);
    });

    test('tells about the previous proxy after a switch and after Off', async () => {
        const window = open();
        machine.claudeProxy = OFFICE;
        await apply(window, OFFICE);
        assert.strictEqual(await apply(window, LAB), 1, 'still the office proxy');
        machine.claudeProxy = LAB;
        assert.strictEqual(await apply(window, ''), 1, 'the lab proxy is left over');
        machine.claudeProxy = '';
        assert.strictEqual(await apply(window, OFFICE), 1, 'the proxy is needed again');
    });

    test('remembers the previous proxy while Off', async () => {
        const window = open();
        machine.claudeProxy = OFFICE;
        await apply(window, OFFICE);
        assert.strictEqual(await apply(window, ''), 1);
        assert.strictEqual(await apply(window, LAB), 1, 'the notice was closed, the office proxy is still there');
    });

    test('leaves a proxy that the user chose alone, On and Off', async () => {
        const window = open();
        machine.claudeProxy = OWN;
        assert.strictEqual(await apply(window, OFFICE), 0);
        assert.strictEqual(await apply(window, LAB), 0);
        assert.strictEqual(await apply(window, ''), 0);
    });

    test('says nothing on Off when Claude Code has no proxy', async () => {
        assert.strictEqual(await apply(open(), ''), 0);
    });

    test('a quick Off and On is not a change', async () => {
        const window = open();
        machine.claudeProxy = OFFICE;
        await apply(window, OFFICE);
        window.monitor.terminalRouteWritten('');
        await clock.tickAsync(PROXY_SETTLE_MS - 1);
        assert.strictEqual(await apply(window, OFFICE), 0);
        assert.strictEqual(machine.reads, 1);
    });

    test('only the focused window tells, and a change made without one is told on the next focus', async () => {
        const [front, back] = [open(), open()];
        back.focused = false;
        front.monitor.terminalRouteWritten(OFFICE);
        assert.strictEqual(await apply(back, OFFICE), 0);
        assert.strictEqual(front.notices, 1);
        back.focused = true;
        back.monitor.focusGained();
        await clock.tickAsync(0);
        assert.strictEqual(back.notices, 0, 'the other window already told it');

        front.focused = false;
        assert.strictEqual(await apply(front, LAB), 0);
        front.focused = true;
        front.monitor.focusGained();
        front.monitor.focusGained();
        await clock.tickAsync(0);
        assert.strictEqual(front.notices, 2);
    });

    test('a window that loses the focus while the settings are read tells it when the focus is back', async () => {
        const window = open();
        let answer: (proxy: string) => void = () => undefined;
        machine.read = () => new Promise(resolve => { answer = resolve; });
        await apply(window, OFFICE);
        window.focused = false;
        answer('');
        await clock.tickAsync(0);
        assert.deepStrictEqual([window.notices, machine.record], [0, undefined]);

        machine.read = async () => '';
        window.focused = true;
        window.monitor.focusGained();
        await clock.tickAsync(0);
        assert.strictEqual(window.notices, 1);
    });

    test('waits for the Claude Code extension, without reading its settings', async () => {
        const window = open();
        window.active = false;
        assert.strictEqual(await apply(window, OFFICE), 0);
        assert.deepStrictEqual([machine.reads, machine.record], [0, undefined]);
        window.active = true;
        window.monitor.focusGained();
        await clock.tickAsync(0);
        assert.strictEqual(window.notices, 1);
    });

    test('with notices off it tells nothing, and nothing later about the same proxy', async () => {
        const window = open();
        window.canNotify = false;
        assert.strictEqual(await apply(window, OFFICE), 0);
        window.canNotify = true;
        assert.strictEqual(await apply(window, OFFICE), 0);
    });

    test('a proxy that changes while the settings are read is judged by its own check', async () => {
        const window = open();
        let answer: (proxy: string) => void = () => undefined;
        machine.read = () => new Promise(resolve => { answer = resolve; });
        await apply(window, OFFICE);
        machine.read = async () => LAB;
        window.monitor.terminalRouteWritten(LAB);
        answer('');
        await clock.tickAsync(0);
        assert.deepStrictEqual([window.notices, machine.record], [0, undefined], 'the office proxy is outdated');
        await clock.tickAsync(PROXY_SETTLE_MS);
        assert.deepStrictEqual([window.notices, machine.record?.route], [0, LAB]);
    });

    test('tells nothing after dispose while the record is being saved', async () => {
        const window = open();
        machine.saved = () => window.monitor.dispose();
        assert.strictEqual(await apply(window, OFFICE), 0);
        assert.strictEqual(machine.record?.route, OFFICE);
    });

    test('tells nothing after dispose, even while a check is running', async () => {
        const window = open();
        let answer: (proxy: string) => void = () => undefined;
        machine.read = () => new Promise(resolve => { answer = resolve; });
        await apply(window, OFFICE);
        window.monitor.dispose();
        answer('');
        await clock.tickAsync(0);
        assert.strictEqual(await apply(window, LAB), 0);
        assert.deepStrictEqual([window.notices, machine.record], [0, undefined]);
    });
});
