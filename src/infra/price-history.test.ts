import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { isoDateSchema } from '../core/iso-date.js';
import type { ShopPrice } from '../core/shop-prices.js';
import { openPriceHistory } from './price-history.js';

const day = (text: string) => isoDateSchema.parse(text);
const normal: ShopPrice = {
  productId: 1,
  shop: 'netto',
  hundredths: 1700,
  multiBuy: null,
  offer: null,
};
const offer: ShopPrice = {
  ...normal,
  shop: 'spar',
  multiBuy: { quantity: 2, hundredths: 2000 },
  offer: { from: day('2027-01-01'), to: null },
};

it('gives back the last day before, as it was saved', () => {
  const history = openPriceHistory(':memory:');
  expect(history.lastBefore(day('2027-01-05'))).toBeNull();
  history.save({ day: day('2027-01-01'), prices: [normal] });
  history.save({ day: day('2027-01-03'), prices: [normal, offer] });
  history.save({ day: day('2027-01-05'), prices: [] });
  expect(history.lastBefore(day('2027-01-05'))).toEqual({
    day: '2027-01-03',
    prices: [normal, offer],
  });
  // A day on which no shop had anything is a day all the same.
  expect(history.lastBefore(day('2027-01-06'))).toEqual({ day: '2027-01-05', prices: [] });
  history.close();
});

it('replaces a day that is saved again', () => {
  const history = openPriceHistory(':memory:');
  history.save({ day: day('2027-01-01'), prices: [normal, offer] });
  history.save({ day: day('2027-01-01'), prices: [offer] });
  expect(history.lastBefore(day('2027-01-02'))?.prices).toEqual([offer]);
  history.close();
});

it('keeps the old day when saving fails', () => {
  const history = openPriceHistory(':memory:');
  history.save({ day: day('2027-01-01'), prices: [normal] });
  const broken = { ...normal, hundredths: 0.5 };
  expect(() => history.save({ day: day('2027-01-01'), prices: [broken] })).toThrow();
  expect(history.lastBefore(day('2027-01-02'))?.prices).toEqual([normal]);
  history.close();
});

it('is a file that only the owner can read, and that lasts', () => {
  const home = mkdtempSync(join(tmpdir(), 'price-history-'));
  try {
    const path = join(home, 'new/prices.sqlite');
    const first = openPriceHistory(path);
    first.save({ day: day('2027-01-01'), prices: [normal] });
    first.close();
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const second = openPriceHistory(path);
    expect(second.lastBefore(day('2027-01-02'))?.prices).toEqual([normal]);
    second.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
