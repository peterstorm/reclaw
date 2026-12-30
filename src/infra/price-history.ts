// ─── Price history (SQLite) ───────────────────────────────────────────────────
//
// The prices of the followed products, one set a day. A file of its own: the receipts are copied from
// the stores, and this can be lost without losing one.

import { chmodSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { isoDateSchema } from '../core/iso-date.js';
import type { PriceHistory } from '../core/price-history.js';
import { ALL_SHOPS, type Shop, type ShopPrice } from '../core/shop-prices.js';

export const PRICE_HISTORY_PATH = join(homedir(), '.local/state/reclaw/groceries/prices.sqlite');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS price_day (day TEXT PRIMARY KEY) STRICT;
CREATE TABLE IF NOT EXISTS price (
  day TEXT NOT NULL REFERENCES price_day (day) ON DELETE CASCADE,
  product_id INTEGER NOT NULL, shop TEXT NOT NULL, hundredths INTEGER NOT NULL,
  deal_quantity INTEGER, deal_hundredths INTEGER,
  is_offer INTEGER NOT NULL, offer_from TEXT, offer_to TEXT,
  CHECK ((deal_quantity IS NULL) = (deal_hundredths IS NULL))
) STRICT;
CREATE INDEX IF NOT EXISTS price_by_day ON price (day);
`;

const dayRow = z.object({ day: isoDateSchema }).optional();

const priceRow = z
  .object({
    product_id: z.number(),
    shop: z.enum(ALL_SHOPS as [Shop, ...Shop[]]),
    hundredths: z.number(),
    deal_quantity: z.number().nullable(),
    deal_hundredths: z.number().nullable(),
    is_offer: z.number(),
    offer_from: isoDateSchema.nullable(),
    offer_to: isoDateSchema.nullable(),
  })
  .transform(
    (row): ShopPrice => ({
      productId: row.product_id,
      shop: row.shop,
      hundredths: row.hundredths,
      multiBuy:
        row.deal_quantity === null || row.deal_hundredths === null
          ? null
          : { quantity: row.deal_quantity, hundredths: row.deal_hundredths },
      offer: row.is_offer === 0 ? null : { from: row.offer_from, to: row.offer_to },
    }),
  );

/** Open the history at `path` (`:memory:` in tests). Only the owner can read the file. */
export const openPriceHistory = (path: string): PriceHistory => {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  if (path !== ':memory:') chmodSync(path, 0o600);
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  return {
    save: ({ day, prices }) => {
      db.exec('BEGIN IMMEDIATE');
      try {
        // Its prices go with it.
        db.prepare('DELETE FROM price_day WHERE day = ?').run(day);
        db.prepare('INSERT INTO price_day (day) VALUES (?)').run(day);
        const add = db.prepare('INSERT INTO price VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
        for (const { productId, shop, hundredths, multiBuy, offer } of prices) {
          const deal = [multiBuy?.quantity ?? null, multiBuy?.hundredths ?? null] as const;
          const dates = [offer?.from ?? null, offer?.to ?? null] as const;
          add.run(day, productId, shop, hundredths, ...deal, offer === null ? 0 : 1, ...dates);
        }
        db.exec('COMMIT');
      } catch (thrown) {
        db.exec('ROLLBACK');
        throw thrown;
      }
    },
    lastBefore: (day) => {
      const last = dayRow.parse(
        db.prepare('SELECT day FROM price_day WHERE day < ? ORDER BY day DESC LIMIT 1').get(day),
      );
      if (last === undefined) return null;
      const rows = db.prepare('SELECT * FROM price WHERE day = ? ORDER BY rowid').all(last.day);
      return { day: last.day, prices: z.array(priceRow).parse(rows) };
    },
    close: () => db.close(),
  };
};
