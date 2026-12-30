// ─── Grocery ledger (SQLite) ──────────────────────────────────────────────────
//
// Every receipt read from a store account, and the login to that account. `node:sqlite` and not
// `bun:sqlite`: the service runs on Bun, the tests on Node, and both have it.

import { chmodSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { STORES, type Store } from '../core/groceries.js';
import type { GroceryLedger } from '../core/grocery-ports.js';
import { isoDateSchema } from '../core/iso-date.js';

export const GROCERY_LEDGER_PATH = join(
  homedir(),
  '.local/state/reclaw/groceries/groceries.sqlite',
);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS login (
  store TEXT PRIMARY KEY, cookies TEXT, ended_at TEXT,
  CHECK ((cookies IS NULL) <> (ended_at IS NULL))
) STRICT;
CREATE TABLE IF NOT EXISTS receipt (
  store TEXT NOT NULL, id TEXT NOT NULL, date TEXT NOT NULL, hundredths INTEGER NOT NULL,
  PRIMARY KEY (store, id)
) STRICT;
CREATE TABLE IF NOT EXISTS receipt_line (
  store TEXT NOT NULL, receipt_id TEXT NOT NULL, position INTEGER NOT NULL,
  product_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL,
  product_group TEXT NOT NULL, quantity REAL NOT NULL, hundredths INTEGER NOT NULL,
  PRIMARY KEY (store, receipt_id, position),
  FOREIGN KEY (store, receipt_id) REFERENCES receipt (store, id) ON DELETE CASCADE
) STRICT;
`;

const storeSchema = z.enum(Object.keys(STORES) as [Store, ...Store[]]);

const loginRow = z.union([
  z
    .object({ cookies: z.string(), ended_at: z.null() })
    .transform(({ cookies }) => ({ kind: 'active' as const, cookies })),
  z
    .object({ cookies: z.null(), ended_at: z.string() })
    .transform(({ ended_at }) => ({ kind: 'ended' as const, at: ended_at })),
]);

const idRow = z.object({ id: z.string() }).transform((row) => row.id);

const receiptRow = z.object({
  store: storeSchema,
  id: z.string(),
  date: isoDateSchema,
  hundredths: z.number(),
});

const lineRow = z
  .object({
    product_id: z.string(),
    name: z.string(),
    description: z.string(),
    product_group: z.string(),
    quantity: z.number(),
    hundredths: z.number(),
  })
  .transform(({ product_id, product_group, ...line }) => ({
    ...line,
    productId: product_id,
    group: product_group,
  }));

const saveReceipt =
  (db: DatabaseSync): GroceryLedger['saveReceipt'] =>
  ({ store, id, date, hundredths, lines }) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      // Its lines go with it.
      db.prepare('DELETE FROM receipt WHERE store = ? AND id = ?').run(store, id);
      db.prepare('INSERT INTO receipt (store, id, date, hundredths) VALUES (?, ?, ?, ?)').run(
        store,
        id,
        date,
        hundredths,
      );
      const save = db.prepare(
        `INSERT INTO receipt_line (store, receipt_id, position, product_id, name, description,
           product_group, quantity, hundredths) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const [at, l] of lines.entries()) {
        const product = [l.productId, l.name, l.description, l.group] as const;
        save.run(store, id, at, ...product, l.quantity, l.hundredths);
      }
      db.exec('COMMIT');
    } catch (thrown) {
      db.exec('ROLLBACK');
      throw thrown;
    }
  };

/** Open the ledger at `path` (`:memory:` in tests). Only the owner can read the file. */
export const openGroceryLedger = (path: string): GroceryLedger => {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  if (path !== ':memory:') chmodSync(path, 0o600);
  // The scheduled sync and a question from chat may meet.
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  const saveLogin = db.prepare(
    'INSERT OR REPLACE INTO login (store, cookies, ended_at) VALUES (?, ?, ?)',
  );

  return {
    login: (store) => {
      const row = db.prepare('SELECT cookies, ended_at FROM login WHERE store = ?').get(store);
      return row === undefined ? { kind: 'none' } : loginRow.parse(row);
    },
    saveLogin: (store, cookies) => {
      saveLogin.run(store, cookies, null);
    },
    endLogin: (store, now) => {
      saveLogin.run(store, null, now.toISOString());
    },
    receiptIds: (store) =>
      new Set(
        z.array(idRow).parse(db.prepare('SELECT id FROM receipt WHERE store = ?').all(store)),
      ),
    saveReceipt: saveReceipt(db),
    receipts: (from, to) => {
      const lines = db.prepare(
        'SELECT * FROM receipt_line WHERE store = ? AND receipt_id = ? ORDER BY position',
      );
      return z
        .array(receiptRow)
        .parse(
          db
            .prepare('SELECT * FROM receipt WHERE date BETWEEN ? AND ? ORDER BY date, store, id')
            .all(from, to),
        )
        .map((receipt) => ({
          ...receipt,
          lines: z.array(lineRow).parse(lines.all(receipt.store, receipt.id)),
        }));
    },
    close: () => db.close(),
  };
};
