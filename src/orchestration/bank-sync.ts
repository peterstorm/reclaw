// ─── Bank linking and sync (shell) ────────────────────────────────────────────
//
// Sequences the gateway and the ledger; the decisions are in src/core/bank.ts.

import type { BankGateway, BankLedger, LedgerAccount } from '../core/bank-ports.js';
import {
  type AccountSync,
  type Bank,
  type BankError,
  type ReadTransactions,
  accountName,
  consentEnd,
  describeBankError,
  fetchWindow,
  parseCallback,
  readTransactions,
  syncMessage,
} from '../core/bank.js';
import { localDate } from '../core/clock.js';
import type { ScriptOutcome } from '../core/script-skill.js';
import { type Result, err, ok } from '../core/types.js';

export type BankPorts = {
  readonly gateway: BankGateway;
  readonly ledger: BankLedger;
  readonly now: () => Date;
};

/** The bank's own day: what "today" means for a balance and for a sync. */
export const BANK_TIME_ZONE = 'Europe/Copenhagen';

/** Start a consent: the address where the user approves with MitID. `state` ties the answer to it. */
export const linkBank = async (
  { gateway, ledger, now }: BankPorts,
  bank: Bank,
  state: string,
): Promise<Result<string, BankError>> => {
  const started = await gateway.startAuthorization(bank, state, consentEnd(bank, now()));
  if (started.ok) ledger.rememberAuthorization(state, now());
  return started;
};

/** Finish a consent with the address the browser ended on. Returns how many accounts it covers. */
export const acceptConsent = async (
  { gateway, ledger }: BankPorts,
  pasted: string,
): Promise<Result<number, string>> => {
  const callback = parseCallback(pasted);
  if (!callback.ok) return callback;
  const { code, state } = callback.value;
  // Someone else's callback would connect their account here.
  if (!ledger.knowsAuthorization(state)) {
    return err('this address does not belong to a link made here, or it was already used');
  }
  const consent = await gateway.openConsent(code);
  if (!consent.ok) return err(describeBankError(consent.error));
  if (consent.value.accounts.length === 0) {
    return err('the bank approved, but no account is linked to the app in the control panel');
  }
  ledger.saveConsent(consent.value, state);
  return ok(consent.value.accounts.length);
};

const syncAccount = async (
  { gateway, ledger, now }: BankPorts,
  account: LedgerAccount,
  uid: string,
): Promise<AccountSync> => {
  const at = now();
  const today = localDate(at, BANK_TIME_ZONE);
  const label = accountName(account);
  const recent = fetchWindow({ historyDue: false, syncedAt: at }, at);
  const window = fetchWindow(account, at);
  // Jyske's full history holds booked rows only; the bills to come are in the dated answer.
  const windows = window.kind === 'history' ? [window, recent] : [window];

  const reads: ReadTransactions[] = [];
  for (const each of windows) {
    const rows = await gateway.transactions(uid, each);
    if (!rows.ok) return { kind: 'failed', label, error: rows.error };
    if (each.kind === 'history') ledger.keepHistory(account.id, rows.value, at);
    reads.push(readTransactions(rows.value, today));
  }
  const balances = await gateway.balances(uid);
  if (!balances.ok) return { kind: 'failed', label, error: balances.error };

  let added = 0;
  for (const read of reads) {
    added += ledger.saveSync(account.id, { read, balances: balances.value, today }, at);
  }
  // The dated rows are in the history too: a set does not report one bad row twice.
  const unreadable = [...new Set(reads.flatMap((read) => read.unreadable))];
  return { kind: 'synced', label, added, unreadable };
};

/**
 * Sync the accounts the consents cover, one after another. `due` leaves out those already read
 * today: a retry must not spend the bank's limit of about four unattended reads a day.
 */
export const syncBank = async (
  ports: BankPorts,
  which: 'all' | 'due',
): Promise<readonly AccountSync[]> => {
  const today = localDate(ports.now(), BANK_TIME_ZONE);
  const results: AccountSync[] = [];
  for (const account of ports.ledger.accounts()) {
    if (account.uid === null) continue;
    const readToday =
      !account.historyDue &&
      account.syncedAt !== null &&
      localDate(account.syncedAt, BANK_TIME_ZONE) === today;
    if (which === 'due' && readToday) continue;
    results.push(await syncAccount(ports, account, account.uid));
  }
  return results;
};

/**
 * The daily run. A failure that a retry may mend throws, so the job is retried and shows as
 * failed; an ended consent is a message, because only the user can mend it.
 */
export const runScheduledSync = async (ports: BankPorts): Promise<ScriptOutcome> => {
  const results = await syncBank(ports, 'due');
  const text = syncMessage(ports.ledger.consents(), results, ports.now());
  const failures = results.flatMap((r) =>
    r.kind === 'failed' && r.error.kind !== 'consent-ended'
      ? [`${r.label}: ${describeBankError(r.error)}`]
      : [],
  );
  // The message goes along: accounts read now are skipped by the retry, which could not repeat it.
  if (failures.length > 0)
    throw new Error([...failures, ...(text === null ? [] : [text])].join('\n'));
  return text === null ? { kind: 'silent' } : { kind: 'message', text };
};
