import { SettledRouteCheck } from './SettledRouteCheck';

/** Shared by every window and kept across restarts. Free of credentials. */
export interface ClaudeCodeProxyRecord {
    /** The route that was checked last; `''` for no proxy. */
    route: string;
    /** The last route that was a proxy, so that a leftover is known while Off. */
    lastProxy: string;
}

export interface ClaudeCodeProxyMonitorOptions {
    isExtensionActive: () => boolean;
    /** The proxy that Claude Code uses, without credentials; `''` for none. */
    readProxy: () => Promise<string>;
    loadRecord: () => Promise<ClaudeCodeProxyRecord | undefined>;
    saveRecord: (record: ClaudeCodeProxyRecord) => Promise<void>;
    canNotify: () => boolean;
    isFocused: () => boolean;
    notify: () => void;
}

/**
 * Tells the user when the Claude Code extension does not use the proxy that
 * otak-proxy applied (#183). The extension takes its proxy from its own
 * settings, which otak-proxy only reads.
 *
 * A proxy that is neither the current one nor the one before it is the user's
 * own choice for Claude Code and is never reported.
 */
export class ClaudeCodeProxyMonitor {
    private readonly routeCheck: SettledRouteCheck;
    private disposed = false;

    constructor(private readonly options: ClaudeCodeProxyMonitorOptions) {
        this.routeCheck = new SettledRouteCheck({
            isFocused: options.isFocused,
            check: (route, claim) => this.checkRoute(route, claim)
        });
    }

    terminalRouteWritten(route: string): void {
        this.routeCheck.written(route);
    }

    focusGained(): void {
        this.routeCheck.focusGained();
    }

    dispose(): void {
        this.disposed = true;
        this.routeCheck.dispose();
    }

    private async checkRoute(route: string, claim: () => boolean): Promise<void> {
        if (!this.options.isExtensionActive()) {
            // Not claimed: Claude Code may start later in this window.
            return;
        }
        const record = await this.options.loadRecord();
        if (record?.route === route) {
            claim();
            return;
        }
        const used = await this.options.readProxy();
        if (!claim()) {
            return;
        }
        await this.options.saveRecord({ route, lastProxy: route || record?.lastProxy || '' });
        const chosenByUser = used !== '' && used !== record?.lastProxy;
        if (used !== route && !chosenByUser && this.options.canNotify() && !this.disposed) {
            this.options.notify();
        }
    }
}
