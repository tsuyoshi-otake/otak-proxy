import { PROXY_SETTLE_MS, SettledRouteCheck } from './SettledRouteCheck';

export interface CodexProxyRestartMonitorOptions {
    /** The `http.proxy` value the Codex extension would read if it started now. */
    readWindowProxy: () => string;
    isCodexExtensionActive: () => boolean;
    /** Never rejects: a Codex that is missing or cannot be asked is not running. */
    isCodexServerRunning: (signal: AbortSignal) => Promise<boolean>;
    /**
     * The terminal route that was last checked against the Codex server, shared
     * by every window and kept across restarts. `undefined`: none recorded yet.
     */
    loadCheckedRoute: () => Promise<string | undefined>;
    saveCheckedRoute: (route: string) => Promise<void>;
    canNotify: () => boolean;
    isFocused: () => boolean;
    notifyWindowReload: () => void;
    notifyServerRestart: () => void;
}

/**
 * Tells the user when a running Codex still uses the proxy it started with
 * (#181). A process keeps its environment, so only a restart can help, and a
 * restart can interrupt work: this monitor decides when to ask, never restarts.
 *
 * Two owners hold an old proxy, and each has its own signal:
 *  - the Codex VS Code extension of this window read `http.proxy` once, when the
 *    window started. Every window compares with its own starting value.
 *  - the Codex background server took the proxy variables of the terminal that
 *    started it. All windows share it, so the focused one checks and the others
 *    see from the recorded route that it was handled.
 *
 * Values are only compared. Nothing here logs them, and the route a caller
 * passes must be free of credentials because it is stored.
 */
export class CodexProxyRestartMonitor {
    private readonly abort = new AbortController();
    private startingWindowProxy: string;
    private notifiedWindowProxy?: string;
    private readonly routeCheck: SettledRouteCheck;
    private windowTimer?: NodeJS.Timeout;
    private disposed = false;

    constructor(private readonly options: CodexProxyRestartMonitorOptions) {
        this.startingWindowProxy = options.readWindowProxy();
        this.routeCheck = new SettledRouteCheck({
            isFocused: options.isFocused,
            check: (route, claim) => this.checkRoute(route, claim)
        });
    }

    windowProxyChanged(): void {
        if (this.disposed) {
            return;
        }
        clearTimeout(this.windowTimer);
        this.windowTimer = setTimeout(() => this.checkWindow(), PROXY_SETTLE_MS);
        this.windowTimer.unref?.();
    }

    /** @param route Where new terminals send traffic, without credentials; `''` for no proxy. */
    terminalRouteWritten(route: string): void {
        this.routeCheck.written(route);
    }

    focusGained(): void {
        this.routeCheck.focusGained();
    }

    dispose(): void {
        this.disposed = true;
        clearTimeout(this.windowTimer);
        this.routeCheck.dispose();
        this.abort.abort();
    }

    private checkWindow(): void {
        const current = this.options.readWindowProxy();
        if (!this.options.isCodexExtensionActive()) {
            // It will read the current value when it starts.
            this.startingWindowProxy = current;
        }
        if (current === this.startingWindowProxy) {
            this.notifiedWindowProxy = undefined;
            return;
        }
        if (current !== this.notifiedWindowProxy && this.options.canNotify()) {
            this.notifiedWindowProxy = current;
            this.options.notifyWindowReload();
        }
    }

    private async checkRoute(route: string, claim: () => boolean): Promise<void> {
        const checked = await this.options.loadCheckedRoute();
        const changed = checked !== undefined && checked !== route;
        const running = changed && this.options.canNotify() &&
            await this.options.isCodexServerRunning(this.abort.signal);
        if (!claim()) {
            return;
        }
        if (checked !== route) {
            await this.options.saveCheckedRoute(route);
        }
        if (running && !this.disposed) {
            this.options.notifyServerRestart();
        }
    }
}
