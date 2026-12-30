// The monthly summary: what the ledger holds, sorted by the user's category note.

import type { BankLedger } from '../core/bank-ports.js';
import { BANK_TIME_ZONE } from '../core/bank.js';
import { localDate } from '../core/clock.js';
import type { ScriptOutcome } from '../core/script-skill.js';
import {
  type CategoryRules,
  type NoteError,
  describeNoteError,
} from '../core/spending-categories.js';
import { type Month, monthBefore, monthlySummary } from '../core/spending-summary.js';
import { type Result, ok } from '../core/types.js';

export type SummaryPorts = {
  readonly ledger: Pick<BankLedger, 'accounts' | 'transactions'>;
  readonly readRules: () => Promise<Result<CategoryRules, NoteError>>;
  readonly now: () => Date;
};

/** Older than any payment a bank still shows. */
const LEDGER_START = '1970-01-01';

/** The day by which every account was read, as `monthlySummary` wants it. */
const readThrough = (ledger: SummaryPorts['ledger']): string | null => {
  const days: string[] = [];
  for (const { history } of ledger.accounts()) {
    if (history.syncedAt === null) return null;
    days.push(localDate(history.syncedAt, BANK_TIME_ZONE));
  }
  return days.sort()[0] ?? null;
};

/** The message about a month, by default the last one that is over. */
export const summariseMonth = async (
  { ledger, readRules, now }: SummaryPorts,
  month: Month = monthBefore(localDate(now(), BANK_TIME_ZONE)),
): Promise<Result<string, NoteError>> => {
  const rules = await readRules();
  if (!rules.ok) return rules;
  const transactions = ledger.transactions(LEDGER_START, month.to);
  return ok(monthlySummary(month, { transactions, readThrough: readThrough(ledger) }, rules.value));
};

/** The scheduled run. A note that does not parse is a message: only the user can mend it. */
export const runMonthlySummary = async (ports: SummaryPorts): Promise<ScriptOutcome> => {
  const summary = await summariseMonth(ports);
  return {
    kind: 'message',
    text: summary.ok ? summary.value : `📊 No monthly summary: ${describeNoteError(summary.error)}`,
  };
};
