import { FallbackCheck } from '../core/types';
import { CommandContext, CommandResult } from './types';

/** A window owns one sequence of toggles. A check can be cancelled, a write
 * must finish before the following removal is allowed to start. */
export class ToggleTurn {
    readonly controller = new AbortController();
    checking = false;
    next?: ToggleTurn;
    consumed = false;
    fallback?: FallbackCheck;

    get signal(): AbortSignal {
        return this.controller.signal;
    }

    /** A second click before the initial mode read is also a cancellation
     * when the pair started from Off. Never discard a request to remove an
     * already active proxy. */
    beginCheck(ctx: CommandContext): void {
        if (this.next) {
            this.next.consumed = true;
            this.controller.abort();
            return;
        }
        this.checking = true;
        ctx.setToggleActivity?.({ kind: 'checking', cancellable: true });
    }

    /** OS detection may outlive the command. Its owner checks the signal
     * before committing a late observation. Always observe a late rejection. */
    async detect(ctx: CommandContext) {
        const { signal } = this;
        signal.throwIfAborted();
        let release!: () => void;
        const cancelled = new Promise<void>(resolve => { release = resolve; });
        signal.addEventListener('abort', release, { once: true });
        try {
            const outcome = await Promise.race([ctx.checkAndUpdateSystemProxy(signal), cancelled]);
            signal.throwIfAborted();
            return outcome;
        } finally {
            signal.removeEventListener('abort', release);
        }
    }
}

const tails = new WeakMap<CommandContext, { turn: ToggleTurn; result: Promise<CommandResult> }>();

export function enqueueToggle(
    ctx: CommandContext,
    execute: (ctx: CommandContext, turn: ToggleTurn) => Promise<CommandResult>
): Promise<CommandResult> {
    const previous = tails.get(ctx);
    if (previous?.turn.checking && !previous.turn.signal.aborted) {
        previous.turn.controller.abort();
        return previous.result;
    }

    const turn = new ToggleTurn();
    if (previous) {
        previous.turn.next = turn;
        // Interrupt monitoring startup, never an in-flight config write.
        previous.turn.controller.abort();
    }
    const run = async (): Promise<CommandResult> => {
        if (turn.consumed) {
            return { success: true };
        }
        try {
            return await execute(ctx, turn);
        } finally {
            turn.checking = false;
            ctx.setToggleActivity?.(undefined);
        }
    };
    const result = (previous?.result ?? Promise.resolve()).then(run, run).finally(() => {
        if (tails.get(ctx)?.turn === turn) {
            tails.delete(ctx);
        }
    });
    tails.set(ctx, { turn, result });
    return result;
}
