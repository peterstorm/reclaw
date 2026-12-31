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
import type { AccountHistory, ReadTransactions } from '../core/bank.js';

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
  counterparty TEXT, text TEXT NOT NULL, mcc TEXT, raw TEXT NOT NULL,
  first_seen_at TEXT NOT NULL, PRIMARY KEY (account_id, state, key)
) STRICT;
CREATE INDEX IF NOT EXISTS bank_transaction_date ON bank_transaction (date);
CREATE TABLE IF NOT EXISTS history_answer (
  account_id TEXT NOT NULL REFERENCES account(id), fetched_at TEXT NOT NULL, rows TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS unreadable_row (
  account_id TEXT NOT NULL REFERENCES account(id), date TEXT NOT NULL, reason TEXT NOT NULL,
  PRIMARY KEY (account_id, date, reason)
) STRICT;
`;

const consentRow = z
  .object({ bank_name: z.string(), session_id: z.string(), valid_until: z.string() })
  .transform((row) => ({
    bankName: row.bank_name,
    sessionId: row.session_id,
    validUntil: new Date(row.valid_until),
  }));

const accountHistory = (due: boolean, syncedAt: Date | null): AccountHistory =>
  due || syncedAt === null ? { kind: 'due', syncedAt } : { kind: 'read', syncedAt };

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
    history: accountHistory(
      row.history_due === 1,
      row.synced_at === null ? null : new Date(row.synced_at),
    ),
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
    text: z.string(),
    mcc: z.string().nullable(),
    first_seen_at: z.string().datetime(),
  })
  .transform(({ account_id, first_seen_at, ...row }) => ({
    ...row,
    accountId: account_id,
    firstSeenAt: new Date(first_seen_at),
  }));

const balanceRow = z.object({
  date: z.string(),
  type: z.string(),
  hundredths: z.number(),
  currency: z.string(),
});

const countRow = z.object({ n: z.number() });
const stateRow = z.object({ state: z.string() });
const reasonRow = z.object({ reason: z.string() }).transform((row) => row.reason);

// ─── Operations ───────────────────────────────────────────────────────────────

const atomically = <T>(db: DatabaseSync, work: () => T): T => {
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

const saveConsent =
  (db: DatabaseSync): BankLedger['saveConsent'] =>
  (consent, state) =>
    atomically(db, () => {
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
      db.prepare(
        `DELETE FROM bank_transaction WHERE state = 'pending'
           AND account_id IN (SELECT id FROM account WHERE bank_name = ? AND uid IS NULL)`,
      ).run(consent.bankName);
    });

const countBooked = (db: DatabaseSync, accountId: string): number =>
  countRow.parse(
    db
      .prepare(
        "SELECT COUNT(*) AS n FROM bank_transaction WHERE account_id = ? AND state = 'booked'",
      )
      .get(accountId),
  ).n;

/** Add or refresh rows and keep why the others are missing. Returns how many booked ones were new. */
const store = (
  db: DatabaseSync,
  accountId: string,
  { transactions, unreadable }: ReadTransactions,
  { today, now }: { readonly today: string; readonly now: Date },
): number => {
  const before = countBooked(db, accountId);
  const save = db.prepare(
    `INSERT INTO bank_transaction (account_id, state, key, date, hundredths, currency,
       counterparty, text, mcc, raw, first_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (account_id, state, key) DO UPDATE SET
       counterparty = excluded.counterparty, text = excluded.text, mcc = excluded.mcc, raw = excluded.raw`,
  );
  const at = now.toISOString();
  for (const { transaction: t, raw } of transactions) {
    const what = [t.counterparty, t.text, t.mcc] as const;
    save.run(accountId, t.state, t.key, t.date, t.hundredths, t.currency, ...what, raw, at);
  }
  // The dated answer repeats the bad rows of the history answer.
  const report = db.prepare(
    'INSERT OR IGNORE INTO unreadable_row (account_id, date, reason) VALUES (?, ?, ?)',
  );
  for (const reason of unreadable) report.run(accountId, today, reason);
  return countBooked(db, accountId) - before;
};

const saveHistory =
  (db: DatabaseSync): BankLedger['saveHistory'] =>
  (accountId, { read, today }, now) => {
    const booked = read.transactions.filter((t) => t.transaction.state === 'booked');
    return atomically(db, () =>
      store(db, accountId, { ...read, transactions: booked }, { today, now }),
    );
  };

const saveSync =
  (db: DatabaseSync): BankLedger['saveSync'] =>
  (accountId, { read, balances, today, seenAt }, now) =>
    atomically(db, () => {
      db.prepare("DELETE FROM bank_transaction WHERE account_id = ? AND state = 'pending'").run(
        accountId,
      );
      const added = store(db, accountId, read, { today, now: seenAt });
      const saveBalance = db.prepare(
        `INSERT OR REPLACE INTO balance (account_id, date, type, hundredths, currency)
         VALUES (?, ?, ?, ?, ?)`,
      );
      for (const b of balances) {
        saveBalance.run(accountId, today, b.type, b.hundredths, b.currency);
      }
      db.prepare('UPDATE account SET synced_at = ?, history_due = 0 WHERE id = ?').run(
        now.toISOString(),
        accountId,
      );
      return added;
    });

const latestBalances =
  (db: DatabaseSync): BankLedger['latestBalances'] =>
  (accountId) => {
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
  };

const datedBalanceRow = balanceRow.extend({ account_id: z.string() });

const allBalances = (db: DatabaseSync): BankLedger['balances'] => {
  const query = `SELECT account_id, date, type, hundredths, currency FROM balance
    ORDER BY date, account_id, type`;
  return () => {
    const rows = z.array(datedBalanceRow).parse(db.prepare(query).all());
    return [...Map.groupBy(rows, (row) => `${row.date}|${row.account_id}`).values()].flatMap(
      (same) => {
        const [first] = same;
        if (first === undefined) return [];
        const balances = same.map(({ type, hundredths, currency }) => ({
          type,
          hundredths,
          currency,
        }));
        return [{ accountId: first.account_id, date: first.date, balances }];
      },
    );
  };
};

// ─── The ledger ───────────────────────────────────────────────────────────────

const openDatabase = (path: string): DatabaseSync => {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  if (path !== ':memory:') chmodSync(path, 0o600);
  // The scheduled sync and a question from chat may meet.
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  return db;
};

/** Open the ledger at `path` (`:memory:` in tests). Only the owner can read the file. */
export const openBankLedger = (path: string): BankLedger => {
  const db = openDatabase(path);
  const run = (sql: string, ...values: readonly string[]): void => {
    db.prepare(sql).run(...values);
  };
  const all = <T extends z.ZodTypeAny>(row: T, sql: string, ...values: readonly string[]) =>
    z.array(row).parse(db.prepare(sql).all(...values));

  return {
    rememberAuthorization: (state, now) =>
      run(
        'INSERT INTO pending_authorization (state, created_at) VALUES (?, ?)',
        state,
        now.toISOString(),
      ),
    knowsAuthorization: (state) =>
      all(stateRow, 'SELECT state FROM pending_authorization WHERE state = ?', state).length > 0,
    saveConsent: saveConsent(db),
    consents: () => all(consentRow, 'SELECT * FROM consent ORDER BY bank_name'),
    accounts: () => all(accountRow, 'SELECT * FROM account ORDER BY label, id'),
    keepHistory: (accountId, rows, now) =>
      run(
        'INSERT INTO history_answer (account_id, fetched_at, rows) VALUES (?, ?, ?)',
        accountId,
        now.toISOString(),
        JSON.stringify(rows),
      ),
    saveHistory: saveHistory(db),
    saveSync: saveSync(db),
    unreadable: (accountId, today) =>
      all(
        reasonRow,
        'SELECT reason FROM unreadable_row WHERE account_id = ? AND date = ? ORDER BY rowid',
        accountId,
        today,
      ),
    transactions: (from, to) =>
      all(
        transactionRow,
        `SELECT account_id, state, key, date, hundredths, currency, counterparty, text, mcc,
           first_seen_at
         FROM bank_transaction WHERE date BETWEEN ? AND ? ORDER BY date, key`,
        from,
        to,
      ),
    latestBalances: latestBalances(db),
    balances: allBalances(db),
    close: () => db.close(),
  };
};
