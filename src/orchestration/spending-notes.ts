// The spending notes: both ledgers and the user's two notes in, the history in the vault out.

import type { BankLedger } from '../core/bank-ports.js';
import { BANK_TIME_ZONE } from '../core/bank.js';
import { localDate } from '../core/clock.js';
import type { SaveNotes } from '../core/generated-notes-port.js';
import type { GroceryLedger } from '../core/grocery-ports.js';
import {
  type Watchlist,
  type WatchlistError,
  describeWatchlistError,
} from '../core/grocery-watchlist.js';
import type { ScriptOutcome } from '../core/script-skill.js';
import { describeNoteError } from '../core/spending-categories.js';
import { spendingNotes } from '../core/spending-notes.js';
import { type Result, err, ok } from '../core/types.js';
import { LEDGER_END, LEDGER_START, type SummaryPorts, readState } from './bank-summary.js';

export type SpendingNotesPorts = {
  readonly ledger: Pick<BankLedger, 'accounts' | 'transactions' | 'balances'>;
  readonly receipts: Pick<GroceryLedger, 'receipts'>;
  readonly readRules: SummaryPorts['readRules'];
  readonly readWatchlist: () => Promise<Result<Watchlist, WatchlistError>>;
  readonly save: SaveNotes;
  readonly now: () => Date;
};

/** Bring the notes up to date. Gives the paths of those that changed, or what the user has to mend. */
export const writeSpendingNotes = async ({
  ledger,
  receipts,
  readRules,
  readWatchlist,
  save,
  now,
}: SpendingNotesPorts): Promise<Result<readonly string[], string>> => {
  const [rules, watchlist] = await Promise.all([readRules(), readWatchlist()]);
  if (!rules.ok) return err(describeNoteError(rules.error));
  if (!watchlist.ok) return err(describeWatchlistError(watchlist.error));
  const covered = new Set(ledger.accounts().flatMap(({ id, uid }) => (uid === null ? [] : [id])));
  const notes = spendingNotes({
    today: localDate(now(), BANK_TIME_ZONE),
    bank: { transactions: ledger.transactions(LEDGER_START, LEDGER_END), ...readState(ledger) },
    balances: ledger.balances().filter(({ accountId }) => covered.has(accountId)),
    rules: rules.value,
    receipts: receipts.receipts(),
    weeklyBudget: watchlist.value.weeklyBudget,
  });
  return ok(await save(notes));
};

/** The scheduled run: silent, unless a note of the user does not parse. */
export const runSpendingNotes = async (ports: SpendingNotesPorts): Promise<ScriptOutcome> => {
  const written = await writeSpendingNotes(ports);
  return written.ok
    ? { kind: 'silent' }
    : { kind: 'message', text: `📒 The spending notes were not updated: ${written.error}` };
};
