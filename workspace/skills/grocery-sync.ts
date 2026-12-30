/**
 * Grocery sync: reads new receipts of the store accounts into the local ledger once a day.
 * This file only wires the adapters; `src/orchestration/grocery-sync.ts` says what a run does.
 */

import type { ScriptContext, ScriptOutcome } from '../../src/core/script-skill.js';
import { GROCERY_LEDGER_PATH, openGroceryLedger } from '../../src/infra/grocery-ledger.js';
import { storePause } from '../../src/infra/store-request.js';
import { connectStore } from '../../src/infra/stores.js';
import { runScheduledGrocerySync } from '../../src/orchestration/grocery-sync.js';

export const run = async ({ now }: ScriptContext): Promise<ScriptOutcome> => {
  const ledger = openGroceryLedger(GROCERY_LEDGER_PATH);
  try {
    return await runScheduledGrocerySync({ ledger, connect: connectStore, now, pause: storePause });
  } finally {
    ledger.close();
  }
};
