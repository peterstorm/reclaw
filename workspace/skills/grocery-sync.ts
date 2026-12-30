/**
 * Grocery sync: reads new orders of the store accounts into the local ledger once a day.
 * This file only wires the adapters; `src/orchestration/grocery-sync.ts` says what a run does.
 */

import type { ScriptContext, ScriptOutcome } from '../../src/core/script-skill.js';
import { GROCERY_LEDGER_PATH, openGroceryLedger } from '../../src/infra/grocery-ledger.js';
import { nemligGateway, nemligPause } from '../../src/infra/nemlig.js';
import { runScheduledGrocerySync } from '../../src/orchestration/grocery-sync.js';

export const run = async ({ now }: ScriptContext): Promise<ScriptOutcome> => {
  const ledger = openGroceryLedger(GROCERY_LEDGER_PATH);
  try {
    const connect = (_store: 'nemlig', cookies: string) => nemligGateway(fetch, cookies);
    return await runScheduledGrocerySync({ ledger, connect, now, pause: nemligPause }, 'nemlig');
  } finally {
    ledger.close();
  }
};
