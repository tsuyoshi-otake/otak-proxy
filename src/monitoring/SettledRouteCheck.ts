/** Long enough for an apply, or a quick Off and On, to reach its final value. */
export const PROXY_SETTLE_MS = 5_000;

export interface SettledRouteCheckOptions {
    isFocused: () => boolean;
    /**
     * Judges one route. `claim` ends the wait for it and must be called before
     * anything is recorded or shown: `false` means that a newer route is
     * settling, that another window has the focus and tells it now, or that the
     * owner is gone, and this check has to stop. A check that returns without a
     * claim runs again when the window gets the focus.
     */
    check: (route: string, claim: () => boolean) => Promise<void>;
}

/**
 * Runs a check for the proxy that new terminals get, once it stops changing and
 * in the focused window only: the tool a notice is about is shared by every
 * window, and the user must be told once (#181, #183).
 */
export class SettledRouteCheck {
    private pendingRoute?: string;
    private timer?: NodeJS.Timeout;
    private running: Promise<void> = Promise.resolve();
    private disposed = false;

    constructor(private readonly options: SettledRouteCheckOptions) {}

    /** @param route Where new terminals send traffic, without credentials; `''` for no proxy. */
    written(route: string): void {
        if (this.disposed) {
            return;
        }
        this.pendingRoute = route;
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {
            this.timer = undefined;
            this.checkWhenFocused();
        }, PROXY_SETTLE_MS);
        this.timer.unref?.();
    }

    focusGained(): void {
        // A route that is still settling is checked by its own timer.
        if (this.timer === undefined) {
            this.checkWhenFocused();
        }
    }

    dispose(): void {
        this.disposed = true;
        clearTimeout(this.timer);
    }

    private checkWhenFocused(): void {
        // One check at a time: a second focus event must not ask twice.
        this.running = this.running.then(async () => {
            const route = this.pendingRoute;
            if (this.disposed || route === undefined || !this.options.isFocused()) {
                return;
            }
            await this.options.check(route, () => {
                if (this.disposed || this.pendingRoute !== route || !this.options.isFocused()) {
                    return false;
                }
                this.pendingRoute = undefined;
                return true;
            });
        }).catch(() => undefined);
    }
}
