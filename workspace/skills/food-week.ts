/**
 * Food week: what the week's food cost, what is probably running low, and where to buy it in one trip.
 * This file only wires the adapters; `src/orchestration/food-shopping.ts` says what a run does.
 */

import type { ScriptContext, ScriptOutcome } from '../../src/core/script-skill.js';
import { BANK_LEDGER_PATH, openBankLedger } from '../../src/infra/bank-ledger.js';
import { readCategoryNote } from '../../src/infra/category-note.js';
import { GROCERY_LEDGER_PATH, openGroceryLedger } from '../../src/infra/grocery-ledger.js';
import { DEFAULT_VAULT_ROOT } from '../../src/infra/learning-vault.js';
import { prejPrices } from '../../src/infra/prej.js';
import { readWatchlistNote } from '../../src/infra/watchlist-note.js';
import { runFoodWeek } from '../../src/orchestration/food-shopping.js';

export const run = async ({ now, env }: ScriptContext): Promise<ScriptOutcome> => {
  const receipts = openGroceryLedger(GROCERY_LEDGER_PATH);
  const ledger = openBankLedger(BANK_LEDGER_PATH);
  try {
    return await runFoodWeek({
      receipts,
      bank: { ledger, readRules: () => readCategoryNote(DEFAULT_VAULT_ROOT) },
      readWatchlist: () => readWatchlistNote(DEFAULT_VAULT_ROOT),
      service: prejPrices(fetch, env.PREJ_API_KEY),
      now,
    });
  } finally {
    ledger.close();
    receipts.close();
  }
};
