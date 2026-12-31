/**
 * Daily spending: what the ledger first stored in the 24 hours up to 07:00, the week's goals and the month so far.
 * This file only wires the adapters; `src/orchestration/bank-summary.ts` says what a run does.
 */

import type { ScriptContext, ScriptOutcome } from '../../src/core/script-skill.js';
import { BANK_LEDGER_PATH, openBankLedger } from '../../src/infra/bank-ledger.js';
import { readCategoryNote } from '../../src/infra/category-note.js';
import { DEFAULT_VAULT_ROOT } from '../../src/infra/learning-vault.js';
import { readWatchlistNote } from '../../src/infra/watchlist-note.js';
import { runDailySpending } from '../../src/orchestration/bank-summary.js';

export const run = async ({ now }: ScriptContext): Promise<ScriptOutcome> => {
  const ledger = openBankLedger(BANK_LEDGER_PATH);
  try {
    const readRules = () => readCategoryNote(DEFAULT_VAULT_ROOT);
    const readWatchlist = () => readWatchlistNote(DEFAULT_VAULT_ROOT);
    return await runDailySpending({ ledger, readRules, readWatchlist, now });
  } finally {
    ledger.close();
  }
};
