// ─── Bank linking and sync (shell) ────────────────────────────────────────────
//
// Sequences the gateway and the ledger; the decisions are in src/core/bank.ts.

import type { BankGateway, BankLedger, LedgerAccount } from '../core/bank-ports.js';
import {
  type AccountSync,
  BANK_TIME_ZONE,
  type Bank,
  type BankError,
  type LinkError,
  accountName,
  consentEnd,
  describeBankError,
  fetchPlan,
  parseCallback,
  readToday,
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
): Promise<Result<number, LinkError>> => {
  const callback = parseCallback(pasted);
  if (!callback.ok) return callback;
  const { code, state } = callback.value;
  if (!ledger.knowsAuthorization(state)) return err({ kind: 'unknown-link' });
  const consent = await gateway.openConsent(code);
  if (!consent.ok) return err({ kind: 'bank', error: consent.error });
  if (consent.value.accounts.length === 0) return err({ kind: 'no-accounts' });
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
  const plan = fetchPlan(account.history, at);
  const failed = (error: BankError, unreadable: readonly string[]): AccountSync => ({
    kind: 'failed',
    label,
    error,
    unreadable,
  });

  let older = { added: 0, unreadable: [] as readonly string[] };
  if (plan.history) {
    const rows = await gateway.transactions(uid, { kind: 'history' });
    if (!rows.ok) return failed(rows.error, []);
    // Stored before anything else can fail: the bank may not offer it a second time.
    ledger.keepHistory(account.id, rows.value, at);
    const read = readTransactions(rows.value, today);
    const added = ledger.saveHistory(account.id, { read, today }, at);
    older = { added, unreadable: read.unreadable };
  }

  const rows = await gateway.transactions(uid, { kind: 'since', from: plan.from });
  if (!rows.ok) return failed(rows.error, older.unreadable);
  const balances = await gateway.balances(uid);
  if (!balances.ok) return failed(balances.error, older.unreadable);
  const read = readTransactions(rows.value, today);
  // Not when the sync began: the daily message may have gone out while the bank was answering, and
  // it is the next one that must tell these rows. A history sync stores twice and is one read.
  const seenAt = plan.history ? at : now();
  const added = ledger.saveSync(account.id, { read, balances: balances.value, today, seenAt }, at);
  return {
    kind: 'synced',
    label,
    added: older.added + added,
    // The dated answer repeats rows of the history answer: a set reports one bad row once.
    unreadable: [...new Set([...older.unreadable, ...read.unreadable])],
  };
};

/**
 * Sync the accounts the consents cover, one after another, and name the ones they do not. `due`
 * leaves out those already read today.
 */
export const syncBank = async (
  ports: BankPorts,
  which: 'all' | 'due',
): Promise<readonly AccountSync[]> => {
  const results: AccountSync[] = [];
  for (const account of ports.ledger.accounts()) {
    if (account.uid === null) {
      results.push({ kind: 'not-covered', label: accountName(account) });
    } else if (which === 'all' || !readToday(account.history, ports.now())) {
      results.push(await syncAccount(ports, account, account.uid));
    }
  }
  return results;
};

/**
 * The daily run. A failure that a retry may mend throws, so the job is retried and shows as
 * failed; an ended consent is a message, because only the user can mend it.
 */
export const runScheduledSync = async (ports: BankPorts): Promise<ScriptOutcome> => {
  const { ledger, now } = ports;
  const results = await syncBank(ports, 'due');
  // From the ledger, not from the results: a retry skips the accounts that were read, and only the
  // last attempt reaches the user.
  const today = localDate(now(), BANK_TIME_ZONE);
  const unreadableToday = ledger.accounts().map((account) => ({
    label: accountName(account),
    rows: ledger.unreadable(account.id, today),
  }));
  const text = syncMessage(ledger.consents(), results, unreadableToday, now());
  const failures = results.flatMap((r) =>
    r.kind === 'failed' && r.error.kind !== 'consent-ended'
      ? [`${r.label}: ${describeBankError(r.error)}`]
      : [],
  );
  // The message goes along: when every retry fails, the error is all the user gets.
  if (failures.length > 0)
    throw new Error([...failures, ...(text === null ? [] : [text])].join('\n'));
  return text === null ? { kind: 'silent' } : { kind: 'message', text };
};
