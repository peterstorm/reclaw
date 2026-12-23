// ─── /mail: from question to Gmail query ──────────────────────────────────────
//
// The planner model sees the user's question and today's date, never an email. It returns a
// MailPlan; code turns that into the queries, so model output cannot add Gmail operators.

import { z } from 'zod';
import { cut, visibleText } from './mail-text.js';
import { type ModelJsonError, parseModelJson } from './model-json.js';
import { type ReplyContext, type Result, err, ok } from './types.js';

// ─── The question ─────────────────────────────────────────────────────────────

const MAX_QUESTION_CHARS = 200;
const MAX_THREAD_QUESTIONS = 3;

/** The question to answer, and the earlier ones it follows up on. All written by the user. */
export type MailQuestion = Readonly<{ earlier: readonly string[]; current: string }>;

const MAIL_USAGE = [
  'Usage: /mail <question>',
  'Example: /mail when is the plumber coming?',
  `A question can be at most ${MAX_QUESTION_CHARS} characters.`,
].join('\n');

// ─── Mail threads ─────────────────────────────────────────────────────────────

const MARKER = '📬';
const SEPARATOR = '➤';

type MailReply = Extract<ReplyContext, { kind: 'text' }>;

/**
 * First line of every message /mail sends. It holds the questions and nothing from an email, so
 * a reply can be recognised, and continued, from the replied-to message alone.
 */
export function mailHeader({ earlier, current }: MailQuestion): string {
  return `${MARKER} ${[...earlier, current].join(` ${SEPARATOR} `)}`;
}

/** Whether this is a reply to a message /mail sent. Its quoted text must never reach chat. */
export function isMailReply(reply: ReplyContext | undefined): reply is MailReply {
  return reply?.kind === 'text' && reply.author === 'assistant' && reply.text.startsWith(MARKER);
}

/** The questions in a mail message's header. The lines below it came from an email: not read. */
function threadQuestions(reply: MailReply): readonly string[] {
  const [header = ''] = reply.text.split('\n', 1);
  return header
    .slice(MARKER.length)
    .split(SEPARATOR)
    .map((question) => cut(question.trim(), MAX_QUESTION_CHARS))
    .filter((question) => question !== '');
}

/** "/mail <question>", or a reply to a mail answer, which follows up on that answer's questions. */
export function parseMailQuestion(
  text: string,
  reply: ReplyContext | undefined,
): Result<MailQuestion, string> {
  const current = visibleText(text)
    .replace(/^\/mail(?=\s|$)/i, '')
    .replaceAll(SEPARATOR, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (current === '' || current.length > MAX_QUESTION_CHARS) return err(MAIL_USAGE);
  const earlier = isMailReply(reply) ? threadQuestions(reply) : [];
  return ok({ earlier: earlier.slice(1 - MAX_THREAD_QUESTIONS), current });
}

// ─── The plan ─────────────────────────────────────────────────────────────────

export type IsoDate = string & { readonly __brand: 'IsoDate' };

const isoDateSchema = z.string().transform((raw, ctx): IsoDate => {
  const time = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? Date.parse(`${raw}T00:00:00Z`) : Number.NaN;
  // The round trip rejects dates such as 2026-02-31, which Date.parse rolls over.
  if (!Number.isNaN(time) && new Date(time).toISOString().startsWith(raw)) return raw as IsoDate;
  ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'expected a YYYY-MM-DD date' });
  return z.NEVER;
});

/** A search term with only letters, digits and `@ . _ + & -`: nothing Gmail reads as an operator. */
type SearchTerm = string & { readonly __brand: 'SearchTerm' };

function searchTerm(raw: string): SearchTerm | null {
  const term = raw
    .normalize('NFC')
    .replace(/[^\p{L}\p{M}\p{N}@._+&-]+/gu, ' ')
    .trim()
    .slice(0, 60)
    .trim();
  return /[\p{L}\p{N}]/u.test(term) ? (term as SearchTerm) : null;
}

const MAX_TERMS = 12;

const termsSchema = z
  .array(z.string())
  .transform((raw) =>
    [...new Set(raw.map(searchTerm))]
      .filter((term): term is SearchTerm => term !== null)
      .slice(0, MAX_TERMS),
  );

const mailPlanSchema = z
  .object({
    from: termsSchema,
    words: termsSchema,
    after: isoDateSchema.nullable(),
    before: isoDateSchema.nullable(),
    hasAttachment: z.boolean().nullable(),
    bill: z.boolean(),
  })
  .refine((plan) => plan.from.length + plan.words.length > 0, 'a plan needs a sender or a word');

export type MailPlan = Readonly<{
  from: readonly SearchTerm[];
  words: readonly SearchTerm[];
  after: IsoDate | null;
  before: IsoDate | null;
  hasAttachment: boolean | null;
  /** The question is about a bill or receipt, whose email often names no trade or job. */
  bill: boolean;
}>;

export function parseMailPlan(reply: string): Result<MailPlan, ModelJsonError> {
  return parseModelJson(reply, mailPlanSchema);
}

/** The plan without its dates and attachment filter, or null when it has none to drop. */
export function widenPlan(plan: MailPlan): MailPlan | null {
  if (plan.after === null && plan.before === null && plan.hasAttachment === null) return null;
  return { ...plan, after: null, before: null, hasAttachment: null };
}

// ─── The queries ──────────────────────────────────────────────────────────────

export type GmailQuery = string & { readonly __brand: 'GmailQuery' };

const gmailDate = (date: IsoDate): string => date.replaceAll('-', '/');

/** `{a b}` is Gmail's OR. */
const anyOf = (terms: readonly string[]): string => `{${terms.join(' ')}}`;

const BILL_WORDS = anyOf([
  'faktura',
  'fakturaen',
  'regning',
  'regningen',
  'kvittering',
  'invoice',
  'receipt',
]);

/**
 * One query for bills when the question is about one, one for the senders and one for the words.
 * They are separate so that a common word cannot bury a sender under newer emails. Dates and
 * attachment narrow each of them.
 */
export function toGmailQueries(plan: MailPlan): readonly GmailQuery[] {
  const from = plan.from.map((term) => `from:"${term}"`);
  const words = plan.words.map((term) => `"${term}"`);
  const narrowing = [
    ...(plan.after !== null ? [`after:${gmailDate(plan.after)}`] : []),
    ...(plan.before !== null ? [`before:${gmailDate(plan.before)}`] : []),
    ...(plan.hasAttachment === null ? [] : [`${plan.hasAttachment ? '' : '-'}has:attachment`]),
  ];
  return [
    ...(plan.bill ? [`${anyOf([...from, ...words])} ${BILL_WORDS}`] : []),
    ...[from, words].filter((terms) => terms.length > 0).map(anyOf),
  ].map((terms) => [terms, ...narrowing].join(' ') as GmailQuery);
}

/** The first of every list, then the second of every list, and so on, each item once. */
export function interleave<T>(lists: readonly (readonly T[])[]): readonly T[] {
  const longest = Math.max(0, ...lists.map((list) => list.length));
  const turns = Array.from({ length: longest }, (_, turn) =>
    lists.flatMap((list) => list.slice(turn, turn + 1)),
  );
  return [...new Set(turns.flat())];
}

// ─── Planner prompt ───────────────────────────────────────────────────────────

export const PLANNER_INSTRUCTIONS = `You turn a question about someone's mailbox into search terms for Gmail.
Reply with one JSON object and nothing else:
{"from": string[], "words": string[], "after": "YYYY-MM-DD" or null, "before": "YYYY-MM-DD" or null, "hasAttachment": true, false or null, "bill": true or false}

- An email matches when ANY entry of "from" or "words" matches. Gmail matches whole words only.
- "from": names, companies or domains the sender may have. "words": words likely to be in the email.
- When the sender is a trade or a kind of business, "from" also needs the short words such companies put in their names, because their emails often name no trade: for an electrician "el", "elteknik", "elservice"; for a plumber "vvs". Short words belong in "from", never in "words".
- The mailbox is mostly Danish, some English. Give terms in both, with the inflected forms and compound words people really write (elektriker, elektrikeren, el-installatør, electrician).
- Only specific terms. Never words found in most mail, such as time, date, meeting, email, tid, dato, hej.
- At most 6 entries in "from" and 10 in "words".
- Set a date only when the question names or clearly implies a period; "before" is exclusive. An email about a coming event was usually sent weeks before it.
- Set "hasAttachment" only when the question asks for a file.
- Set "bill" to true when the email may be a bill, an invoice or a receipt.
- Earlier questions, when given, only explain what the current one refers to.`;

export function plannerInput(question: MailQuestion, today: string): string {
  return JSON.stringify({
    today,
    earlierQuestions: question.earlier,
    question: question.current,
  });
}
