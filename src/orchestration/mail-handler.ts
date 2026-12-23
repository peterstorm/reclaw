// ─── /mail: plan, search, read, check ─────────────────────────────────────────
//
// Sequences the steps of ADR 0018. The planner never sees an email; each email is read by its own
// isolated run, so one that fools its reader spoils only its own answer.

import { localDate } from '../core/clock.js';
import {
  type EmailReading,
  type EmailRecord,
  type MailReport,
  type MailSearchFailure,
  READER_INSTRUCTIONS,
  formatMailOutcome,
  parseMailFinding,
  readerInput,
  verifiedFindings,
  verifyQuote,
} from '../core/mail-answer.js';
import { type MailMessage, screenMail } from '../core/mail-message.js';
import {
  type MailPlan,
  type MailQuestion,
  PLANNER_INSTRUCTIONS,
  interleave,
  parseMailPlan,
  plannerInput,
  toGmailQueries,
  widenPlan,
} from '../core/mail-search.js';
import type { GmailId, IsolatedModel, Mailbox } from '../core/mailbox.js';
import { type Result, err, ok } from '../core/types.js';

/** Emails read for one question. */
export const MAX_EMAILS = 40;
/** Emails read before checking whether the question is answered. */
export const ROUND_SIZE = 8;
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

/** Logged too: when Gmail or the CLI changes, only the reason shows it. */
function unread(reason: string): EmailReading {
  console.warn(`[mail] email not read: ${reason}`);
  return { kind: 'unread', reason };
}

async function readMessage(
  deps: MailSearchDeps,
  question: MailQuestion,
  message: MailMessage,
): Promise<Result<EmailReading, MailSearchFailure>> {
  const readable = screenMail(message);
  if (!readable.ok) return ok({ kind: 'withheld' });
  const reply = await deps.model(
    READER_INSTRUCTIONS,
    readerInput(question, readable.value, deps.timeZone),
  );
  if (!reply.ok) {
    // A failed run costs one email. Every other failure would hit the next run too.
    return reply.error.kind === 'failed'
      ? ok(unread(reply.error.reason))
      : err({ kind: 'model', failure: reply.error });
  }
  const finding = parseMailFinding(reply.value);
  if (!finding.ok) return ok(unread(`reader reply ${finding.error.kind}`));
  if (finding.value.kind === 'irrelevant') return ok({ kind: 'irrelevant' });
  const verified = verifyQuote(finding.value, readable.value);
  return ok(verified.ok ? { kind: 'answered', finding: verified.value } : { kind: 'rejected' });
}

async function readEmail(
  deps: MailSearchDeps,
  question: MailQuestion,
  id: GmailId,
): Promise<Result<EmailRecord, MailSearchFailure>> {
  const message = await deps.mailbox.read(id);
  if (!message.ok) {
    return message.error.kind === 'unavailable'
      ? ok({ reading: unread(message.error.detail), receivedAt: null })
      : err({ kind: 'mailbox', failure: message.error });
  }
  const reading = await readMessage(deps, question, message.value);
  return reading.ok
    ? ok({ reading: reading.value, receivedAt: message.value.receivedAt })
    : reading;
}

/** Read the given emails, a few at a time, and add them to the report. */
async function readRound(
  deps: MailSearchDeps,
  question: MailQuestion,
  ids: readonly GmailId[],
  before: MailReport,
): Promise<Result<MailReport, MailSearchFailure>> {
  const readings = new Map(before.readings);
  for (let start = 0; start < ids.length; start += PARALLEL_READERS) {
    const batch = await Promise.all(
      ids
        .slice(start, start + PARALLEL_READERS)
        .map(async (id) => ({ id, record: await readEmail(deps, question, id) })),
    );
    for (const { id, record } of batch) {
      if (!record.ok) return record;
      readings.set(id, record.value);
    }
  }
  return ok({ ...before, readings });
}

const isAnswered = (report: MailReport): boolean => verifiedFindings(report.readings).length > 0;

/**
 * Search with one plan and read what it finds, except emails already read, in rounds: until a
 * round answers the question, nothing is left, or MAX_EMAILS are read.
 */
async function searchWith(
  deps: MailSearchDeps,
  question: MailQuestion,
  plan: MailPlan,
  before: MailReport,
): Promise<Result<MailReport, MailSearchFailure>> {
  const lists: (readonly GmailId[])[] = [];
  for (const query of toGmailQueries(plan)) {
    // One more than can be read, to know whether any are left.
    const found = await deps.mailbox.search(query, MAX_EMAILS + 1);
    if (!found.ok) return err({ kind: 'mailbox', failure: found.error });
    lists.push(found.value);
  }

  const candidates = interleave(lists).filter((id) => !before.readings.has(id));
  const readable = candidates.slice(0, MAX_EMAILS - before.readings.size);
  let report = before;
  for (let start = 0; start < readable.length && !isAnswered(report); start += ROUND_SIZE) {
    const round = readable.slice(start, start + ROUND_SIZE);
    const next = await readRound(deps, question, round, report);
    if (!next.ok) return next;
    report = next.value;
  }
  const { readings } = report;
  return ok({ readings, more: candidates.some((id) => !readings.has(id)) });
}

async function search(
  deps: MailSearchDeps,
  question: MailQuestion,
): Promise<Result<MailReport, MailSearchFailure>> {
  const plan = await planSearch(deps, question);
  if (!plan.ok) return plan;

  const nothingRead: MailReport = { readings: new Map(), more: false };
  const first = await searchWith(deps, question, plan.value, nothingRead);
  // `more` without an answer means MAX_EMAILS were read: nothing is left for a wider search.
  if (!first.ok || isAnswered(first.value) || first.value.more) return first;

  // Widened once, by code. An email never suggests the next search.
  const wider = widenPlan(plan.value);
  return wider === null ? first : searchWith(deps, question, wider, first.value);
}

export function createMailSearch(deps: MailSearchDeps): MailSearch {
  return async (question) =>
    formatMailOutcome(question, await search(deps, question), deps.timeZone);
}
