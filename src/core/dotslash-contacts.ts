// ─── dotslash.dev contacts (functional core) ─────────────────────────────────────
//
// What the site's contacts.jsonl holds that the user has not seen yet, and the Telegram message
// about it. Anyone can fill in the contact form, so no agent reads what it stores (ADR 0019).
// No I/O: workspace/skills/dotslash-contacts.ts reads the file and keeps the progress.

import { z } from 'zod';
import { cut } from './mail-text.js';
import { markdownToTelegramHtml } from './markdown-to-telegram.js';
import { type ReplyContext, type Result, err, ok } from './types.js';

/** Prints the whole file. The user can run it too. */
export const READ_COMMAND =
  'kubectl exec -n dotslash-dev deploy/dotslash-dev -- cat /app/data/contacts.jsonl';

/** A moment as toISOString writes it, so that the order of the texts is the order in time. */
export type Instant = string & { readonly __brand: 'Instant' };

const instantOf = (date: Date): Instant => date.toISOString() as Instant;

const instantSchema = z.string().transform((raw, ctx): Instant => {
  const date = new Date(raw);
  if (!Number.isNaN(date.getTime())) return instantOf(date);
  ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'not a time' });
  return z.NEVER;
});

const contactSchema = z.object({
  email: z.string(),
  message: z.string(),
  timestamp: instantSchema,
});

export type Contact = Readonly<z.output<typeof contactSchema>>;

const jsonOrUndefined = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** Every contact in the file, and how many of its lines are not one. */
export const parseContacts = (
  file: string,
): { readonly contacts: readonly Contact[]; readonly unreadable: number } => {
  const lines = file.split('\n').filter((line) => line.trim() !== '');
  const contacts = lines.flatMap((line) => {
    const parsed = contactSchema.safeParse(jsonOrUndefined(line));
    return parsed.success ? [parsed.data] : [];
  });
  return { contacts, unreadable: lines.length - contacts.length };
};

// ─── Progress ─────────────────────────────────────────────────────────────────

const FIRST_RUN_LOOKBACK_MS = 7 * 86_400_000;
const RETRY_WINDOW_MS = 3_600_000;

const markSchema = z.object({ newest: instantSchema, unreadable: z.number().int().nonnegative() });

/** How much of the file has been reported: the newest contact, and the lines that are not one. */
export type Mark = Readonly<z.output<typeof markSchema>>;

const progressSchema = z.object({ ranAt: instantSchema, before: markSchema, after: markSchema });

export const serializeProgress = (now: Date, before: Mark, after: Mark): string =>
  JSON.stringify({ ranAt: instantOf(now), before, after });

/**
 * Where this run starts. A run within an hour of the last one starts where that one did: it is
 * most likely its retry, and the message may never have been stored. Twice is better than never.
 */
export const startingMark = (stored: string | undefined, now: Date): Result<Mark, string> => {
  if (stored === undefined) {
    const newest = instantOf(new Date(now.getTime() - FIRST_RUN_LOOKBACK_MS));
    return ok({ newest, unreadable: 0 });
  }
  const parsed = progressSchema.safeParse(jsonOrUndefined(stored));
  if (!parsed.success) return err('the stored progress is not readable');
  const { ranAt, before, after } = parsed.data;
  return ok(now.getTime() - Date.parse(ranAt) < RETRY_WINDOW_MS ? before : after);
};

/** The message about everything after `start`, or null when that is nothing, and the new mark. */
export const report = (
  file: string,
  start: Mark,
): { readonly message: string | null; readonly end: Mark } => {
  const { contacts, unreadable } = parseContacts(file);
  const fresh = contacts
    .filter(({ timestamp }) => timestamp > start.newest)
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  return {
    message: contactsMessage(fresh, Math.max(0, unreadable - start.unreadable)),
    end: { newest: fresh.at(-1)?.timestamp ?? start.newest, unreadable },
  };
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
const inCode = (text: string, max: number): string => cut(text.replaceAll('`', "'").trim(), max);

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

const isCut = ({ email, message }: Contact): boolean =>
  email.trim().length > MAX_EMAIL_CHARS || asTyped(message).trim().length > MAX_MESSAGE_CHARS;

const count = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;

const messageOf = (contacts: readonly Contact[], unreadable: number, fitting: number): string => {
  const shown = contacts.slice(0, fitting);
  const left = contacts.length - shown.length;
  return [
    `${MARKER} dotslash.dev: ${count(contacts.length, 'new message')}`,
    ...shown.map(contactBlock),
    ...(left > 0 ? [`…and ${left} more.`] : []),
    ...(unreadable > 0 ? [`${count(unreadable, 'new line')} in the file could not be read.`] : []),
    ...(left > 0 || unreadable > 0 || shown.some(isCut) ? [`Everything: \`${READ_COMMAND}\``] : []),
  ].join('\n\n');
};

/**
 * The message about these contacts, or null when there is nothing to say. It always fits in one
 * Telegram message, because only the first of several would start with the marker isContactsReply
 * needs.
 */
export const contactsMessage = (contacts: readonly Contact[], unreadable = 0): string | null => {
  if (contacts.length === 0 && unreadable === 0) return null;
  const fits = (n: number): boolean =>
    markdownToTelegramHtml(messageOf(contacts, unreadable, n)).length <= MAX_HTML_CHARS;
  let fitting = 0;
  while (fitting < contacts.length && fits(fitting + 1)) fitting += 1;
  return messageOf(contacts, unreadable, fitting);
};

/** Whether this is a reply to a message about contacts. Its quoted text must never reach chat. */
export const isContactsReply = (reply: ReplyContext): boolean =>
  reply.kind === 'text' && reply.author === 'assistant' && reply.text.startsWith(MARKER);
