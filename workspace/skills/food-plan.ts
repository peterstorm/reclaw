/**
 * Food plan: burgers for Friday, one dish for Saturday and Sunday, and when to have it delivered.
 * This file only wires the adapters; `src/orchestration/food-plan.ts` says what a run does.
 */

import type { ScriptContext, ScriptOutcome } from '../../src/core/script-skill.js';
import { DISH_HISTORY_PATH, openDishHistory } from '../../src/infra/dish-history.js';
import { readFoodPlanNote } from '../../src/infra/food-plan-note.js';
import { GROCERY_LEDGER_PATH, openGroceryLedger } from '../../src/infra/grocery-ledger.js';
import { DEFAULT_VAULT_ROOT } from '../../src/infra/learning-vault.js';
import { connectMeals } from '../../src/infra/stores.js';
import { runFoodPlan } from '../../src/orchestration/food-plan.js';

export const run = async ({ now }: ScriptContext): Promise<ScriptOutcome> => {
  const ledger = openGroceryLedger(GROCERY_LEDGER_PATH);
  const history = openDishHistory(DISH_HISTORY_PATH);
  try {
    return await runFoodPlan({
      ledger,
      history,
      connect: connectMeals,
      readSettings: () => readFoodPlanNote(DEFAULT_VAULT_ROOT),
      now,
    });
  } finally {
    history.close();
    ledger.close();
  }
};
