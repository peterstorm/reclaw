// ─── dotslash.dev contacts (functional core) ─────────────────────────────────────
//
// Reading the site's contacts.jsonl, picking the submissions newer than the last
// run and writing the Telegram message about them. Anyone can write one, so no
// agent reads them (ADR 0019). No I/O: workspace/skills/dotslash-contacts.ts
// fetches the file and persists the cursor.

import { markdownToTelegramHtml } from './markdown-to-telegram.js';
import { type ReplyContext, type Result, err, ok } from './types.js';

export type Contact = {
  readonly email: string;
  readonly message: string;
  readonly timestamp: string;
  readonly ip: string;
};

const isContact = (value: unknown): value is Contact =>
  typeof value === 'object' &&
  value !== null &&
  'email' in value &&
  typeof value.email === 'string' &&
  'message' in value &&
  typeof value.message === 'string' &&
  'timestamp' in value &&
  typeof value.timestamp === 'string' &&
  !Number.isNaN(Date.parse(value.timestamp)) &&
  'ip' in value &&
  typeof value.ip === 'string';

// A warning never echoes the line: it holds a sender's email and message.
const parseContactLine = (line: string): Result<Contact, string> => {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return err('[WARN] skipping a contacts.jsonl line that is not JSON');
  }
  return isContact(raw)
    ? ok(raw)
    : err('[WARN] skipping a contact record without email, message, time and ip');
};

/** Every readable contact in the file, and one warning per non-blank line skipped, in file order. */
export const parseContacts = (
  raw: string,
): { readonly contacts: readonly Contact[]; readonly warnings: readonly string[] } => {
  const parsed = raw
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .map(parseContactLine);
  return {
    contacts: parsed.flatMap((r) => (r.ok ? [r.value] : [])),
    warnings: parsed.flatMap((r) => (r.ok ? [] : [r.error])),
  };
};

/** The contacts after `since`, oldest first, and the cursor to persist: the newest one's timestamp, or null when there is none. */
export const contactsSince = (
  all: readonly Contact[],
  since: string,
): { readonly fresh: readonly Contact[]; readonly cursor: string | null } => {
  const fresh = all
    .filter((c) => c.timestamp > since)
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  return { fresh, cursor: fresh.at(-1)?.timestamp ?? null };
};

// ─── The Telegram message ─────────────────────────────────────────────────────

const MARKER = '📨';
/** Telegram's limit, which it applies to the text and we to the longer HTML. */
const MAX_HTML_CHARS = 4096;
const MAX_EMAIL_CHARS = 100;
const MAX_MESSAGE_CHARS = 600;

const HTML_UNESCAPE: ReadonlyArray<readonly [entity: string, char: string]> = [
  ['&lt;', '<'],
  ['&gt;', '>'],
  ['&quot;', '"'],
  ['&#39;', "'"],
  ['&amp;', '&'], // last, so "&amp;lt;" becomes the "&lt;" that was typed
];

/** What the sender typed: the site stores messages HTML-escaped. */
const asTyped = (stored: string): string =>
  HTML_UNESCAPE.reduce((text, [entity, char]) => text.replaceAll(entity, char), stored);

/** Without backticks a text cannot end the code block it is shown in, so it adds no link or format. */
const inCode = (text: string, max: number): string => {
  const quoted = text.replaceAll('`', "'").trim();
  return quoted.length > max ? `${quoted.slice(0, max)}…` : quoted;
};

const receivedAt = new Intl.DateTimeFormat('en-GB', {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  timeZone: 'Europe/Copenhagen',
});

const contactBlock = ({ email, message, timestamp }: Contact): string => {
  const from = email.trim() === '' ? 'no email address' : `\`${inCode(email, MAX_EMAIL_CHARS)}\``;
  const time = receivedAt.format(new Date(timestamp));
  return `**${time}** ${from}\n\`\`\`\n${inCode(asTyped(message), MAX_MESSAGE_CHARS)}\n\`\`\``;
};

const messageOf = (contacts: readonly Contact[], shown: number): string => {
  const left = contacts.length - shown;
  const whole = `kubectl exec -n dotslash-dev deploy/dotslash-dev -- tail -n ${contacts.length} /app/data/contacts.jsonl`;
  const cut = contacts
    .slice(0, shown)
    .some((c) => asTyped(c.message).trim().length > MAX_MESSAGE_CHARS);
  return [
    `${MARKER} dotslash.dev: ${contacts.length} new ${contacts.length === 1 ? 'message' : 'messages'}`,
    ...contacts.slice(0, shown).map(contactBlock),
    ...(left > 0 ? [`…and ${left} more.`] : []),
    ...(left > 0 || cut ? [`Everything: \`${whole}\``] : []),
  ].join('\n\n');
};

/**
 * The message about these contacts, or null when there are none. It always fits in one Telegram
 * message, because only the first one of several would start with the marker isContactsReply needs.
 */
export const contactsMessage = (contacts: readonly Contact[]): string | null => {
  if (contacts.length === 0) return null;
  const fits = (shown: number): boolean =>
    markdownToTelegramHtml(messageOf(contacts, shown)).length <= MAX_HTML_CHARS;
  let shown = 0;
  while (shown < contacts.length && fits(shown + 1)) shown += 1;
  return messageOf(contacts, shown);
};

/** Whether this is a reply to a message about contacts. Its quoted text must never reach chat. */
export const isContactsReply = (reply: ReplyContext): boolean =>
  reply.kind === 'text' && reply.author === 'assistant' && reply.text.startsWith(MARKER);
