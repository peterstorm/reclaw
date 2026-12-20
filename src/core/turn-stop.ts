// ─── Turn Stop ────────────────────────────────────────────────────────────────
//
// A chat turn's status message carries an inline "⏹ Stop" button. Its callback
// data names the turn; pressing it ends the registered turn early and its partial
// reply is delivered. This module holds the pure part: the turn id, the callback
// data that encodes it, and the wording of a stopped reply.
//
// (Bot API message drafts with `can_stop` were tried first, 2026-12-20: on the
// user's client the draft expired within seconds and never showed the button.)

/** A stoppable chat turn's identifier: a positive integer, unique per turn. */
export type TurnId = number & { readonly __brand: 'TurnId' };

/** Largest turn id reclaw mints (keeps callback data short and 32-bit safe). */
export const MAX_TURN_ID = 2 ** 31 - 1;

/** Read a turn id; null when it is not a positive safe integer. */
export function parseTurnId(raw: unknown): TurnId | null {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0 ? (raw as TurnId) : null;
}

/** Mint a turn id from a uniform random integer in [1, MAX_TURN_ID]; the caller supplies the randomness. */
export function turnIdFrom(randomInt: number): TurnId {
  const id = parseTurnId(randomInt);
  if (id === null || id > MAX_TURN_ID) throw new Error(`turn id out of range: ${randomInt}`);
  return id;
}

const STOP_PREFIX = 'stop:';

/** The stop button's callback data for a turn (Telegram allows up to 64 bytes). */
export function stopCallbackData(turnId: TurnId): string {
  return `${STOP_PREFIX}${turnId}`;
}

/** The turn a stop button's callback data names; null for any other callback data. */
export function parseStopCallback(data: string): TurnId | null {
  if (!data.startsWith(STOP_PREFIX)) return null;
  const digits = data.slice(STOP_PREFIX.length);
  return /^[1-9][0-9]{0,15}$/.test(digits) ? parseTurnId(Number(digits)) : null;
}

export const STOP_BUTTON_TEXT = '⏹ Stop';
export const STOPPED_MARKER = '⏹ Stopped.';
export const STOPPED_BEFORE_REPLY = '⏹ Stopped before any reply.';

/** The reply delivered for a turn the user stopped: what it had written, then the marker. */
export function stoppedReply(partial: string): string {
  const written = partial.trim();
  return written.length === 0 ? STOPPED_BEFORE_REPLY : `${written}\n\n${STOPPED_MARKER}`;
}
