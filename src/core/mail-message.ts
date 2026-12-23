// ─── MailMessage: one Gmail message, reduced to what /mail reads ──────────────

import { z } from 'zod';
import { cut, htmlToVisibleText, visibleLine, visibleText } from './mail-text.js';
import { type GmailId, gmailIdSchema } from './mailbox.js';
import { type Result, err, ok } from './types.js';

export type MailMessage = Readonly<{
  id: GmailId;
  /** Address in the From header, or the whole header when it holds none. Can be forged. */
  from: string;
  /** Name in the From header; free text chosen by the sender. */
  fromName: string;
  subject: string;
  /** When Gmail received it, not the sender's Date header. */
  receivedAt: Date;
  /** Visible text of the body, cut to MAX_BODY_CHARS. */
  body: string;
  attachmentCount: number;
  /** Gmail's authentication checks failed: the sender may be forged. */
  senderFailedChecks: boolean;
}>;

export const MAX_BODY_CHARS = 20_000;
/** HTML beyond this is not converted; newsletters stay far below it. */
const MAX_HTML_CHARS = 1_000_000;

// ─── Wire shape ───────────────────────────────────────────────────────────────

const headerSchema = z.object({ name: z.string(), value: z.string() });
type Header = z.infer<typeof headerSchema>;

type MailPart = Readonly<{
  mimeType?: string | undefined;
  filename?: string | undefined;
  headers?: readonly Header[] | undefined;
  body?: Readonly<{ data?: string | undefined; attachmentId?: string | undefined }> | undefined;
  parts?: readonly MailPart[] | undefined;
}>;

const partSchema: z.ZodType<MailPart> = z.lazy(() =>
  z.object({
    mimeType: z.string().optional(),
    filename: z.string().optional(),
    headers: z.array(headerSchema).optional(),
    body: z.object({ data: z.string().optional(), attachmentId: z.string().optional() }).optional(),
    parts: z.array(partSchema).optional(),
  }),
);

const messageSchema = z.object({
  id: gmailIdSchema,
  internalDate: z.string().regex(/^\d{1,15}$/),
  labelIds: z.array(z.string()).optional(),
  payload: partSchema,
});

// ─── Parts ────────────────────────────────────────────────────────────────────

function headerValue(headers: readonly Header[] | undefined, name: string): string {
  return headers?.find((header) => header.name.toLowerCase() === name)?.value ?? '';
}

/** The message's parts, itself first, depth first. */
function flattenParts(part: MailPart): readonly MailPart[] {
  return [part, ...(part.parts ?? []).flatMap(flattenParts)];
}

const isAttachment = (part: MailPart): boolean => (part.filename ?? '') !== '';

/** Gmail normally hands out UTF-8. A part that is not valid UTF-8 is read as Western European. */
function decodePart(part: MailPart): string {
  const bytes = Buffer.from(part.body?.data ?? '', 'base64url');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

function textOf(parts: readonly MailPart[], mimeType: string): string {
  return parts
    .filter((part) => part.mimeType === mimeType && !isAttachment(part))
    .map(decodePart)
    .join('\n\n');
}

/** What Gmail shows: the HTML version when it has visible text, else the plain one. */
function bodyText(parts: readonly MailPart[]): string {
  const html = htmlToVisibleText(textOf(parts, 'text/html').slice(0, MAX_HTML_CHARS));
  return cut(html !== '' ? html : visibleText(textOf(parts, 'text/plain')), MAX_BODY_CHARS);
}

/** Gmail names a large part by id instead of sending its content. */
const isTextLeftOut = (part: MailPart): boolean =>
  /^text\/(?:plain|html)$/.test(part.mimeType ?? '') &&
  !isAttachment(part) &&
  part.body?.data === undefined &&
  part.body?.attachmentId !== undefined;

// ─── Sender ───────────────────────────────────────────────────────────────────

function parseSender(header: string): Pick<MailMessage, 'from' | 'fromName'> {
  const from = visibleLine(header.slice(0, 1_000));
  // The address is the <…> at the very end: a display name or a comment may contain another.
  const angled = /^(.*)<([^<>\s]+)>$/.exec(from);
  if (angled === null) return { from, fromName: '' };
  const [, name = '', address = ''] = angled;
  return { from: address, fromName: name.replace(/"/g, '').trim() };
}

/**
 * Whether Gmail's own Authentication-Results say the sender could not be confirmed: DMARC failed,
 * or there is no DMARC result and neither SPF nor DKIM passed. Only the header Gmail's receiving
 * server put on top is read; a message without it (one the user sent) is not flagged.
 */
function failedSenderChecks(headers: readonly Header[] | undefined): boolean {
  const results = headerValue(headers, 'authentication-results');
  if (!/^\s*mx\.google\.com\s*;/i.test(results)) return false;
  const verdicts = results
    .split(';')
    .map((entry) => /^\s*(dmarc|spf|dkim)=(\w+)/i.exec(entry))
    .filter((found) => found !== null)
    .map(([, method = '', verdict = '']) => `${method}=${verdict}`.toLowerCase());
  if (verdicts.includes('dmarc=fail')) return true;
  if (verdicts.includes('dmarc=pass')) return false;
  return !verdicts.includes('spf=pass') && !verdicts.includes('dkim=pass');
}

// ─── Parse ────────────────────────────────────────────────────────────────────

/** Parse a Gmail `messages.get` response with `format=full`. The error never quotes the message. */
export function parseGmailMessage(raw: unknown): Result<MailMessage, string> {
  const parsed = messageSchema.safeParse(raw);
  if (!parsed.success) {
    return err(
      `unexpected message shape at ${parsed.error.issues[0]?.path.join('.') || 'the top'}`,
    );
  }
  const { id, internalDate, payload } = parsed.data;
  const parts = flattenParts(payload);
  const body = bodyText(parts);
  if (body === '' && parts.some(isTextLeftOut)) return err('text left out by Gmail');
  return ok({
    id,
    ...parseSender(headerValue(payload.headers, 'from')),
    subject: visibleLine(headerValue(payload.headers, 'subject')),
    receivedAt: new Date(Number(internalDate)),
    body,
    attachmentCount: parts.filter(isAttachment).length,
    senderFailedChecks: failedSenderChecks(payload.headers),
  });
}

// ─── Login codes and password resets ──────────────────────────────────────────

const ACCOUNT_SECURITY =
  /\b(?:verification|security|confirmation|login|log-in|sign-?in|one[- ]time|single[- ]use|access|authentication|2fa) ?(?:pass)?code\b|\bone[- ]time (?:pin|password)\b|\botp\b|\b(?:reset|change|forgot|recover) (?:your |my |the )?password\b|\bpassword (?:reset|recovery)\b|\bmagic link\b|\b(?:sign|log)[- ]?in link\b|\bverify your (?:account|email|identity)\b|\bnew (?:sign|log)[- ]?in\b|engangskode|bekræftelseskode|verifikationskode|verificeringskode|sikkerhedskode|loginkode|login-kode|adgangskode|nulstil(?:le)? (?:din |dit |dine )?(?:kode|kodeord|password)|glemt (?:din |dit )?(?:kode|kodeord|password)/i;

/** How far into the body to look: these mails say what they are at once. */
const SECURITY_OPENING_CHARS = 600;

/** A message a model may read. Only `screenMail` makes one. */
export type ReadableMail = MailMessage & { readonly __brand: 'ReadableMail' };

/**
 * Refuses a mail that looks like a login code or a password reset, so it is never shown to a
 * model or in an answer. Matching on wording misses some, so this lowers the damage of a stolen
 * answer; it does not rule it out.
 */
export function screenMail(message: MailMessage): Result<ReadableMail, 'account-security'> {
  const opening = visibleLine(
    `${message.subject}\n${message.body.slice(0, SECURITY_OPENING_CHARS)}`,
  );
  return ACCOUNT_SECURITY.test(opening) ? err('account-security') : ok(message as ReadableMail);
}
