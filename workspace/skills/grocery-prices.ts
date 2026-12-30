/**
 * Grocery prices: tells which followed products became clearly cheaper than the user usually pays.
 * This file only wires the adapters; `src/orchestration/food-shopping.ts` says what a run does.
 */

import type { ScriptContext, ScriptOutcome } from '../../src/core/script-skill.js';
import { GROCERY_LEDGER_PATH, openGroceryLedger } from '../../src/infra/grocery-ledger.js';
import { DEFAULT_VAULT_ROOT } from '../../src/infra/learning-vault.js';
import { prejPrices } from '../../src/infra/prej.js';
import { PRICE_HISTORY_PATH, openPriceHistory } from '../../src/infra/price-history.js';
import { readWatchlistNote } from '../../src/infra/watchlist-note.js';
import { runPriceAlert } from '../../src/orchestration/food-shopping.js';

export const run = async ({ now, env }: ScriptContext): Promise<ScriptOutcome> => {
  const receipts = openGroceryLedger(GROCERY_LEDGER_PATH);
  const history = openPriceHistory(PRICE_HISTORY_PATH);
  try {
    return await runPriceAlert({
      receipts,
      history,
      readWatchlist: () => readWatchlistNote(DEFAULT_VAULT_ROOT),
      service: prejPrices(fetch, env.PREJ_API_KEY),
      now,
    });
  } finally {
    history.close();
    receipts.close();
  }
};
