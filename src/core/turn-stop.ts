// ─── Turn Stop ────────────────────────────────────────────────────────────────
//
// A chat turn streams into a Telegram message draft (Bot API sendMessageDraft)
// that carries a stop button. Pressing it sends a `stopped_message_generation`
// update naming the chat and the draft id; the turn registered under that pair
// ends early and its partial reply is delivered. This module holds the pure part:
// the draft id value and the wording of a stopped reply.

/** Telegram's per-turn draft identifier: a non-zero integer, unique per turn. */
export type DraftId = number & { readonly __brand: 'DraftId' };

/** Largest draft id reclaw mints: Telegram ids are signed 32-bit safe. */
export const MAX_DRAFT_ID = 2 ** 31 - 1;

/** Read a draft id from a Telegram update; null when it is not a positive integer. */
export function parseDraftId(raw: unknown): DraftId | null {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0 ? (raw as DraftId) : null;
}

/**
 * Mint a draft id from a uniform random integer in [1, MAX_DRAFT_ID]. The caller
 * supplies the randomness, so this stays pure; 0 is excluded because Telegram
 * silently ignores a zero draft id.
 */
export function draftIdFrom(randomInt: number): DraftId {
  const id = parseDraftId(randomInt);
  if (id === null || id > MAX_DRAFT_ID) throw new Error(`draft id out of range: ${randomInt}`);
  return id;
}

export const STOPPED_MARKER = '⏹ Stopped.';
export const STOPPED_BEFORE_REPLY = '⏹ Stopped before any reply.';

/** The reply delivered for a turn the user stopped: what it had written, then the marker. */
export function stoppedReply(partial: string): string {
  const written = partial.trim();
  return written.length === 0 ? STOPPED_BEFORE_REPLY : `${written}\n\n${STOPPED_MARKER}`;
}
