// ─── Turn Stops ───────────────────────────────────────────────────────────────
//
// The running chat turns that can be stopped, keyed by chat and draft id. The
// chat handler registers a turn before its agent runs and ends the registration
// when the run returns; Telegram's stop update aborts the matching turn's signal,
// which the runner turns into killing the agent and returning what it streamed.
// Process-local by design: the bot and the chat worker share one process.

import type { DraftId } from '../core/turn-stop.js';

/** One registered turn: abort-on-stop signal, and the call that unregisters it. */
export type RunningTurn = {
  readonly signal: AbortSignal;
  readonly end: () => void;
};

export type TurnStops = {
  /** Register the turn streaming `draftId` in `chatId`. */
  readonly begin: (chatId: number, draftId: DraftId) => RunningTurn;
  /** Stop that turn; false when no such turn is running (it already finished). */
  readonly stop: (chatId: number, draftId: DraftId) => boolean;
};

export function createTurnStops(): TurnStops {
  const running = new Map<string, AbortController>();
  const keyOf = (chatId: number, draftId: DraftId): string => `${chatId}:${draftId}`;

  return {
    begin: (chatId, draftId) => {
      const key = keyOf(chatId, draftId);
      const controller = new AbortController();
      running.set(key, controller);
      return {
        signal: controller.signal,
        end: () => {
          if (running.get(key) === controller) running.delete(key);
        },
      };
    },
    stop: (chatId, draftId) => {
      const controller = running.get(keyOf(chatId, draftId));
      if (controller === undefined) return false;
      controller.abort();
      return true;
    },
  };
}
