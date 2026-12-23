// ─── /mail: plan, search, read, check ─────────────────────────────────────────
//
// Sequences the steps of ADR 0018. The planner never sees an email; each email is read by its own
// isolated run, so one that fools its reader spoils only its own answer.

import { localDate } from '../core/clock.js';
import {
  type EmailReading,
  type EmailReadings,
  type MailSearchFailure,
  READER_INSTRUCTIONS,
  formatMailOutcome,
  parseMailFinding,
  readerInput,
  verifiedFindings,
  verifyQuote,
} from '../core/mail-answer.js';
import { type MailMessage, isAccountSecurityMail } from '../core/mail-message.js';
import {
  type MailPlan,
  type MailQuestion,
  PLANNER_INSTRUCTIONS,
  parseMailPlan,
  plannerInput,
  toGmailQuery,
  widenPlan,
} from '../core/mail-search.js';
import type { GmailId, IsolatedModel, Mailbox } from '../core/mailbox.js';
import { type Result, err, ok } from '../core/types.js';

/** Emails read per search. */
export const MAX_EMAILS = 8;
/** Reader runs at once; each is a CLI process of a few hundred MB in the shared agents slice. */
const PARALLEL_READERS = 3;

type MailSearchDeps = Readonly<{
  mailbox: Mailbox;
  model: IsolatedModel;
  timeZone: string;
  now: () => Date;
}>;

/** Answers a question from the mailbox. Resolves to the message to send; it does not reject. */
export type MailSearch = (question: MailQuestion) => Promise<string>;

async function planSearch(
  deps: MailSearchDeps,
  question: MailQuestion,
): Promise<Result<MailPlan, MailSearchFailure>> {
  const today = localDate(deps.now(), deps.timeZone);
  const reply = await deps.model(PLANNER_INSTRUCTIONS, plannerInput(question, today));
  if (!reply.ok) return err({ kind: 'model', failure: reply.error });
  const plan = parseMailPlan(reply.value);
  return plan.ok ? plan : err({ kind: 'no-plan' });
}

async function readMessage(
  deps: MailSearchDeps,
  question: MailQuestion,
  message: MailMessage,
): Promise<Result<EmailReading, MailSearchFailure>> {
  if (isAccountSecurityMail(message)) return ok({ kind: 'withheld' });
  const reply = await deps.model(
    READER_INSTRUCTIONS,
    readerInput(question, message, deps.timeZone),
  );
  if (!reply.ok) {
    // A usage limit or a broken isolation stops the search; any other failure costs one email.
    return reply.error.kind === 'failed'
      ? ok({ kind: 'unread' })
      : err({ kind: 'model', failure: reply.error });
  }
  const finding = parseMailFinding(reply.value);
  if (!finding.ok) return ok({ kind: 'unread' });
  if (finding.value.kind === 'irrelevant') return ok({ kind: 'irrelevant' });
  const verified = verifyQuote(finding.value, message);
  return ok(verified.ok ? { kind: 'answered', finding: verified.value } : { kind: 'rejected' });
}

async function readEmail(
  deps: MailSearchDeps,
  question: MailQuestion,
  id: GmailId,
): Promise<Result<EmailReading, MailSearchFailure>> {
  const message = await deps.mailbox.read(id);
  if (message.ok) return readMessage(deps, question, message.value);
  return message.error.kind === 'unavailable'
    ? ok({ kind: 'unread' })
    : err({ kind: 'mailbox', failure: message.error });
}

/** Search with one plan and read what it finds, except emails already read. */
async function searchWith(
  deps: MailSearchDeps,
  question: MailQuestion,
  plan: MailPlan,
  before: EmailReadings,
): Promise<Result<EmailReadings, MailSearchFailure>> {
  const found = await deps.mailbox.search(toGmailQuery(plan), MAX_EMAILS);
  if (!found.ok) return err({ kind: 'mailbox', failure: found.error });

  const unread = found.value.filter((id) => !before.has(id));
  const readings = new Map(before);
  for (let start = 0; start < unread.length; start += PARALLEL_READERS) {
    const batch = await Promise.all(
      unread
        .slice(start, start + PARALLEL_READERS)
        .map(async (id) => ({ id, reading: await readEmail(deps, question, id) })),
    );
    for (const { id, reading } of batch) {
      if (!reading.ok) return reading;
      readings.set(id, reading.value);
    }
  }
  return ok(readings);
}

async function search(
  deps: MailSearchDeps,
  question: MailQuestion,
): Promise<Result<EmailReadings, MailSearchFailure>> {
  const plan = await planSearch(deps, question);
  if (!plan.ok) return plan;

  const first = await searchWith(deps, question, plan.value, new Map());
  if (!first.ok || verifiedFindings(first.value).length > 0) return first;

  // Widened once, by code. An email never suggests the next search.
  const wider = widenPlan(plan.value);
  return wider === null ? first : searchWith(deps, question, wider, first.value);
}

export function createMailSearch(deps: MailSearchDeps): MailSearch {
  return async (question) =>
    formatMailOutcome(question, await search(deps, question), deps.timeZone);
}
