/**
 * Bank summary: last month's spending from the local ledger, once a month.
 * This file only wires the adapters; `src/orchestration/bank-summary.ts` says what a run does.
 */

import type { ScriptContext, ScriptOutcome } from '../../src/core/script-skill.js';
import { BANK_LEDGER_PATH, openBankLedger } from '../../src/infra/bank-ledger.js';
import { readCategoryNote } from '../../src/infra/category-note.js';
import { DEFAULT_VAULT_ROOT } from '../../src/infra/learning-vault.js';
import { runMonthlySummary } from '../../src/orchestration/bank-summary.js';

export const run = async ({ now }: ScriptContext): Promise<ScriptOutcome> => {
  const ledger = openBankLedger(BANK_LEDGER_PATH);
  try {
    const readRules = () => readCategoryNote(DEFAULT_VAULT_ROOT);
    return await runMonthlySummary({ ledger, readRules, now });
  } finally {
    ledger.close();
  }
};
