// The monthly summary and the daily message: what the ledger holds, sorted by the user's category note.
// The daily one also holds the week against the goals in the watchlist.

import type { BankLedger } from '../core/bank-ports.js';
import { BANK_TIME_ZONE } from '../core/bank.js';
import { localDate } from '../core/clock.js';
import { type DailyMessage, dailySpending } from '../core/daily-spending.js';
import type { Watchlist, WatchlistError } from '../core/grocery-watchlist.js';
import type { ScriptOutcome } from '../core/script-skill.js';
import {
  type CategoryRules,
  type NoteError,
  describeNoteError,
} from '../core/spending-categories.js';
import { monthlySummary } from '../core/spending-summary.js';
import { type LedgerView, type Month, monthBefore } from '../core/spending.js';
import { type Result, ok } from '../core/types.js';

export type SummaryPorts = {
  readonly ledger: Pick<BankLedger, 'accounts' | 'transactions'>;
  readonly readRules: () => Promise<Result<CategoryRules, NoteError>>;
  readonly now: () => Date;
};

/** Older than any payment a bank still shows. */
export const LEDGER_START = '1970-01-01';
export const LEDGER_END = '9999-12-31';

/** How far the accounts were read. */
export const readState = (
  ledger: SummaryPorts['ledger'],
): Pick<LedgerView, 'readThrough' | 'lost'> => {
  const reads = ledger.accounts().map(({ uid, history: { syncedAt } }) => ({
    covered: uid !== null,
    day: syncedAt === null ? null : localDate(syncedAt, BANK_TIME_ZONE),
  }));
  // An account the consent leaves out is never read again, so it must not hold the others back.
  const covered = reads.filter((read) => read.covered).map(({ day }) => day);
  return {
    readThrough: covered.includes(null) ? null : (covered.sort()[0] ?? null),
    lost: reads.flatMap((read) => (read.covered || read.day === null ? [] : [read.day])),
  };
};

/** The message about a month, by default the last one that is over. */
export const summariseMonth = async (
  { ledger, readRules, now }: SummaryPorts,
  month: Month = monthBefore(localDate(now(), BANK_TIME_ZONE)),
): Promise<Result<string, NoteError>> => {
  const rules = await readRules();
  if (!rules.ok) return rules;
  const transactions = ledger.transactions(LEDGER_START, month.to);
  return ok(monthlySummary(month, { transactions, ...readState(ledger) }, rules.value));
};

/** The scheduled run. A note that does not parse is a message: only the user can mend it. */
export const runMonthlySummary = async (ports: SummaryPorts): Promise<ScriptOutcome> => {
  const summary = await summariseMonth(ports);
  return {
    kind: 'message',
    text: summary.ok ? summary.value : `📊 No monthly summary: ${describeNoteError(summary.error)}`,
  };
};

export type DailyPorts = SummaryPorts & {
  readonly ledger: Pick<BankLedger, 'latestBalances'>;
  readonly readWatchlist: () => Promise<Result<Watchlist, WatchlistError>>;
};

/** This morning's message. */
export const summariseDay = async ({
  ledger,
  readRules,
  readWatchlist,
  now,
}: DailyPorts): Promise<Result<DailyMessage, NoteError>> => {
  const [rules, goals] = await Promise.all([readRules(), readWatchlist()]);
  if (!rules.ok) return rules;
  const day = localDate(now(), BANK_TIME_ZONE);
  const balances = ledger.accounts().flatMap(({ id }) => ledger.latestBalances(id) ?? []);
  // Also a row with a later day of booking: it is news when it is first stored.
  const transactions = ledger.transactions(LEDGER_START, LEDGER_END);
  const view = { transactions, balances, goals, ...readState(ledger) };
  return ok(dailySpending(day, view, rules.value));
};

/** The scheduled run: silent on a day without news. */
export const runDailySpending = async (ports: DailyPorts): Promise<ScriptOutcome> => {
  const day = await summariseDay(ports);
  if (!day.ok)
    return {
      kind: 'message',
      text: `🧾 No daily spending message: ${describeNoteError(day.error)}`,
    };
  // The sync itself tells the user when it could not read an account.
  return day.value.kind === 'news' ? { kind: 'message', text: day.value.text } : { kind: 'silent' };
};
