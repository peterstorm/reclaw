/**
 * Bank sync: reads the linked bank accounts into the local ledger once a day.
 * This file only wires the adapters; `src/orchestration/bank-sync.ts` says what a run does.
 */

import type { ScriptContext, ScriptOutcome } from '../../src/core/script-skill.js';
import { BANK_LEDGER_PATH, openBankLedger } from '../../src/infra/bank-ledger.js';
import { enableBankingGateway, loadEnableBankingApp } from '../../src/infra/enable-banking.js';
import { runScheduledSync } from '../../src/orchestration/bank-sync.js';

export const run = async ({ now }: ScriptContext): Promise<ScriptOutcome> =>
  runScheduledSync({
    ledger: openBankLedger(BANK_LEDGER_PATH),
    gateway: enableBankingGateway(await loadEnableBankingApp(), { fetch, now }),
    now,
  });
