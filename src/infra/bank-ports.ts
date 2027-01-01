// ─── Bank Desk I/O ports ──────────────────────────────────────────────────────
//
// Opens the bank SQLite ledger (and, when needed, the Enable Banking adapter)
// for a single request, closing the ledger when the work finishes.

import type { BankLedger, BankPorts } from '../core/bank-ports.js';
import { BANK_LEDGER_PATH, openBankLedger } from './bank-ledger.js';
import { enableBankingGateway, loadEnableBankingApp } from './enable-banking.js';

export type BankLedgerRunner = <T>(work: (ledger: BankLedger) => Promise<T> | T) => Promise<T>;
export type BankPortsRunner = <T>(work: (ports: BankPorts) => Promise<T>) => Promise<T>;

/** Open only the local SQLite bank ledger (no Enable Banking credentials needed). */
export const withBankLedger: BankLedgerRunner = async (work) => {
  const ledger = openBankLedger(BANK_LEDGER_PATH);
  try {
    return await work(ledger);
  } finally {
    ledger.close();
  }
};

/** Load Enable Banking credentials, open the local ledger, and run `work`. */
export const withBankPorts: BankPortsRunner = async (work) => {
  const now = (): Date => new Date();
  const app = await loadEnableBankingApp();
  const gateway = enableBankingGateway(app, { fetch, now });
  const ledger = openBankLedger(BANK_LEDGER_PATH);
  try {
    return await work({ gateway, ledger, now });
  } finally {
    ledger.close();
  }
};
