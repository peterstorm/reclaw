// ─── Turn Stops ───────────────────────────────────────────────────────────────
//
// The running chat turns that can be stopped, keyed by chat and turn id. The
// chat handler registers a turn before its agent runs and ends the registration
// when the run returns; a press of the turn's stop button aborts its signal,
// which the runner turns into killing the agent and returning what it streamed.
// Process-local by design: the bot and the chat worker share one process.

import type { TurnId } from '../core/turn-stop.js';

/** One registered turn: abort-on-stop signal, and the call that unregisters it. */
export type RunningTurn = {
  readonly signal: AbortSignal;
  readonly end: () => void;
};

export type TurnStops = {
  /** Register the turn streaming `turnId` in `chatId`. */
  readonly begin: (chatId: number, turnId: TurnId) => RunningTurn;
  /** Stop that turn; false when no such turn is running (it already finished). */
  readonly stop: (chatId: number, turnId: TurnId) => boolean;
};

export function createTurnStops(): TurnStops {
  const running = new Map<string, AbortController>();
  const keyOf = (chatId: number, turnId: TurnId): string => `${chatId}:${turnId}`;

  return {
    begin: (chatId, turnId) => {
      const key = keyOf(chatId, turnId);
      const controller = new AbortController();
      running.set(key, controller);
      return {
        signal: controller.signal,
        end: () => {
          if (running.get(key) === controller) running.delete(key);
        },
      };
    },
    stop: (chatId, turnId) => {
      const controller = running.get(keyOf(chatId, turnId));
      if (controller === undefined) return false;
      controller.abort();
      return true;
    },
  };
}
