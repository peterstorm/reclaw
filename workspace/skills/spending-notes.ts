/**
 * Spending notes: the spending history in the vault, made anew from both ledgers every morning.
 * This file only wires the adapters; `src/orchestration/spending-notes.ts` says what a run does.
 */

import type { ScriptContext, ScriptOutcome } from '../../src/core/script-skill.js';
import { BANK_LEDGER_PATH, openBankLedger } from '../../src/infra/bank-ledger.js';
import { readCategoryNote } from '../../src/infra/category-note.js';
import { saveNotesIn } from '../../src/infra/generated-notes.js';
import { GROCERY_LEDGER_PATH, openGroceryLedger } from '../../src/infra/grocery-ledger.js';
import { DEFAULT_VAULT_ROOT } from '../../src/infra/learning-vault.js';
import { readWatchlistNote } from '../../src/infra/watchlist-note.js';
import { runSpendingNotes } from '../../src/orchestration/spending-notes.js';

export const run = async ({ now }: ScriptContext): Promise<ScriptOutcome> => {
  const receipts = openGroceryLedger(GROCERY_LEDGER_PATH);
  const ledger = openBankLedger(BANK_LEDGER_PATH);
  try {
    return await runSpendingNotes({
      ledger,
      receipts,
      readRules: () => readCategoryNote(DEFAULT_VAULT_ROOT),
      readWatchlist: () => readWatchlistNote(DEFAULT_VAULT_ROOT),
      save: saveNotesIn(DEFAULT_VAULT_ROOT),
      now,
    });
  } finally {
    ledger.close();
    receipts.close();
  }
};
