// ─── Command dashes ───────────────────────────────────────────────────────────
//
// Telegram clients (iOS above all) "smart-punctuate" a typed `--force` into `—force` (em dash)
// or `–force` (en dash). A slash command that takes flags must see the ASCII `--` it was typed
// as, so the router normalises once, before any command parser looks at the text.

/** Em, en, figure, horizontal-bar and minus dashes, plus the double hyphen-like `‐‑‒` forms. */
const DASH_FLAG = /(^|\s)[\u2010-\u2015\u2212]+(?=[A-Za-z])/g;

/**
 * For a slash command, turn a typographic dash that starts a flag (`—force`, `–limit`) into `--`.
 * Text that is not a slash command, and dashes inside words or sentences, are left alone.
 */
export function normalizeCommandDashes(text: string): string {
  return text.trimStart().startsWith('/') ? text.replace(DASH_FLAG, '$1--') : text;
}
