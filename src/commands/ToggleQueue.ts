import { FallbackCheck, ProxyMode } from '../core/types';
import { CommandContext, CommandResult } from './types';

/** A window owns one sequence of toggles. A check can be cancelled, a write
 * must finish before the following removal is allowed to start. */
export class ToggleTurn {
    readonly controller = new AbortController();
    checking = false;
    targetMode?: ProxyMode;
    writing = false;
    cleanupAfterWrite = false;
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
        // Freeze the direction before waiting. A synced Off can arrive while
        // an Auto write or monitoring startup is still finishing. An aborted
        // check already consumed its cancelling click, so a third is fresh.
        if (!previous.turn.checking && previous.turn.targetMode !== undefined) {
            turn.targetMode = ctx.getNextMode(previous.turn.targetMode);
            turn.cleanupAfterWrite = turn.targetMode === ProxyMode.Off && previous.turn.writing;
        }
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
