// ─── Bank ledger (SQLite) ─────────────────────────────────────────────────────
//
// Every booked transaction ever fetched, kept past what the bank still shows. `node:sqlite`
// and not `bun:sqlite`: the service runs on Bun, the tests on Node, and both have it.

import { chmodSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { BankLedger } from '../core/bank-ports.js';

export const BANK_LEDGER_PATH = join(homedir(), '.local', 'state', 'reclaw', 'bank', 'bank.sqlite');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS pending_authorization (state TEXT PRIMARY KEY, created_at TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS consent (
  bank_name TEXT PRIMARY KEY, session_id TEXT NOT NULL, valid_until TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS account (
  id TEXT PRIMARY KEY, uid TEXT, bank_name TEXT NOT NULL, label TEXT NOT NULL, number TEXT,
  currency TEXT NOT NULL, history_due INTEGER NOT NULL, synced_at TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS balance (
  account_id TEXT NOT NULL REFERENCES account(id), date TEXT NOT NULL, type TEXT NOT NULL,
  hundredths INTEGER NOT NULL, currency TEXT NOT NULL, PRIMARY KEY (account_id, date, type, currency)
) STRICT;
CREATE TABLE IF NOT EXISTS bank_transaction (
  account_id TEXT NOT NULL REFERENCES account(id),
  state TEXT NOT NULL CHECK (state IN ('booked', 'pending')),
  key TEXT NOT NULL, date TEXT NOT NULL, hundredths INTEGER NOT NULL, currency TEXT NOT NULL,
  counterparty TEXT, counterparty_account TEXT, text TEXT NOT NULL, mcc TEXT, raw TEXT NOT NULL,
  first_seen_at TEXT NOT NULL, PRIMARY KEY (account_id, state, key)
) STRICT;
CREATE INDEX IF NOT EXISTS bank_transaction_date ON bank_transaction (date);
CREATE TABLE IF NOT EXISTS history_answer (
  account_id TEXT NOT NULL REFERENCES account(id), fetched_at TEXT NOT NULL, rows TEXT NOT NULL
) STRICT;
`;

const consentRow = z
  .object({ bank_name: z.string(), session_id: z.string(), valid_until: z.string() })
  .transform((row) => ({
    bankName: row.bank_name,
    sessionId: row.session_id,
    validUntil: new Date(row.valid_until),
  }));

const accountRow = z
  .object({
    id: z.string(),
    uid: z.string().nullable(),
    bank_name: z.string(),
    label: z.string(),
    number: z.string().nullable(),
    history_due: z.number(),
    synced_at: z.string().nullable(),
  })
  .transform((row) => ({
    id: row.id,
    uid: row.uid,
    bankName: row.bank_name,
    label: row.label,
    number: row.number,
    historyDue: row.history_due === 1,
    syncedAt: row.synced_at === null ? null : new Date(row.synced_at),
  }));

const transactionRow = z
  .object({
    account_id: z.string(),
    state: z.enum(['booked', 'pending']),
    key: z.string(),
    date: z.string(),
    hundredths: z.number(),
    currency: z.string(),
    counterparty: z.string().nullable(),
    counterparty_account: z.string().nullable(),
    text: z.string(),
    mcc: z.string().nullable(),
  })
  .transform(({ account_id, counterparty_account, ...row }) => ({
    ...row,
    accountId: account_id,
    counterpartyAccount: counterparty_account,
  }));

const balanceRow = z.object({
  date: z.string(),
  type: z.string(),
  hundredths: z.number(),
  currency: z.string(),
});

const countRow = z.object({ n: z.number() });

/** Open the ledger at `path` (`:memory:` in tests). Only the owner can read the file. */
export const openBankLedger = (path: string): BankLedger => {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  if (path !== ':memory:') chmodSync(path, 0o600);
  // The scheduled sync and a question from chat may meet.
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);

  const atomically = <T>(work: () => T): T => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (thrown) {
      db.exec('ROLLBACK');
      throw thrown;
    }
  };

  const countBooked = (accountId: string): number =>
    countRow.parse(
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM bank_transaction WHERE account_id = ? AND state = 'booked'",
        )
        .get(accountId),
    ).n;

  return {
    rememberAuthorization: (state, now) => {
      db.prepare('INSERT INTO pending_authorization (state, created_at) VALUES (?, ?)').run(
        state,
        now.toISOString(),
      );
    },

    knowsAuthorization: (state) =>
      countRow.parse(
        db.prepare('SELECT COUNT(*) AS n FROM pending_authorization WHERE state = ?').get(state),
      ).n > 0,

    saveConsent: (consent, state) =>
      atomically(() => {
        db.prepare('DELETE FROM pending_authorization WHERE state = ?').run(state);
        db.prepare(
          `INSERT INTO consent (bank_name, session_id, valid_until) VALUES (?, ?, ?)
           ON CONFLICT (bank_name) DO UPDATE SET
             session_id = excluded.session_id, valid_until = excluded.valid_until`,
        ).run(consent.bankName, consent.sessionId, consent.validUntil.toISOString());
        // The uids of the old consent are dead; an account the new one leaves out keeps its history.
        db.prepare('UPDATE account SET uid = NULL WHERE bank_name = ?').run(consent.bankName);
        const save = db.prepare(
          `INSERT INTO account (id, uid, bank_name, label, number, currency, history_due)
           VALUES (?, ?, ?, ?, ?, ?, 1)
           ON CONFLICT (id) DO UPDATE SET
             uid = excluded.uid, bank_name = excluded.bank_name, label = excluded.label,
             number = excluded.number, currency = excluded.currency, history_due = 1`,
        );
        for (const a of consent.accounts) {
          save.run(a.id, a.uid, consent.bankName, a.label, a.number, a.currency);
        }
      }),

    consents: () =>
      z.array(consentRow).parse(db.prepare('SELECT * FROM consent ORDER BY bank_name').all()),

    accounts: () =>
      z.array(accountRow).parse(db.prepare('SELECT * FROM account ORDER BY label, id').all()),

    keepHistory: (accountId, rows, now) => {
      db.prepare('INSERT INTO history_answer (account_id, fetched_at, rows) VALUES (?, ?, ?)').run(
        accountId,
        now.toISOString(),
        JSON.stringify(rows),
      );
    },

    saveSync: (accountId, { read, balances, today }, now) =>
      atomically(() => {
        const at = now.toISOString();
        const before = countBooked(accountId);
        db.prepare("DELETE FROM bank_transaction WHERE account_id = ? AND state = 'pending'").run(
          accountId,
        );
        const save = db.prepare(
          `INSERT INTO bank_transaction (account_id, state, key, date, hundredths, currency,
             counterparty, counterparty_account, text, mcc, raw, first_seen_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (account_id, state, key) DO UPDATE SET
             counterparty = excluded.counterparty, counterparty_account = excluded.counterparty_account,
             text = excluded.text, mcc = excluded.mcc, raw = excluded.raw`,
        );
        for (const { transaction: t, raw } of read.transactions) {
          const what = [t.counterparty, t.counterpartyAccount, t.text, t.mcc] as const;
          save.run(accountId, t.state, t.key, t.date, t.hundredths, t.currency, ...what, raw, at);
        }
        const saveBalance = db.prepare(
          `INSERT OR REPLACE INTO balance (account_id, date, type, hundredths, currency)
           VALUES (?, ?, ?, ?, ?)`,
        );
        for (const b of balances) {
          saveBalance.run(accountId, today, b.type, b.hundredths, b.currency);
        }
        db.prepare('UPDATE account SET synced_at = ?, history_due = 0 WHERE id = ?').run(
          at,
          accountId,
        );
        return countBooked(accountId) - before;
      }),

    transactions: (from, to) =>
      z.array(transactionRow).parse(
        db
          .prepare(
            `SELECT account_id, state, key, date, hundredths, currency, counterparty,
               counterparty_account, text, mcc
             FROM bank_transaction WHERE date BETWEEN ? AND ? ORDER BY date, key`,
          )
          .all(from, to),
      ),

    latestBalances: (accountId) => {
      const rows = z.array(balanceRow).parse(
        db
          .prepare(
            `SELECT date, type, hundredths, currency FROM balance
             WHERE account_id = ? AND date = (SELECT MAX(date) FROM balance WHERE account_id = ?)
             ORDER BY type`,
          )
          .all(accountId, accountId),
      );
      const [first] = rows;
      return first === undefined
        ? null
        : { date: first.date, balances: rows.map(({ date: _date, ...balance }) => balance) };
    },
  };
};
