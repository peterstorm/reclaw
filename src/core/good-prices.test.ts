import { describe, expect, it } from 'vitest';
import { goodPriceLines, goodPrices, newlyGood, priceAlert } from './good-prices.js';
import type { FollowedProduct, Watchlist } from './grocery-watchlist.js';
import type { Supply } from './household-supply.js';
import { isoDateSchema } from './iso-date.js';
import type { ShopPrice } from './shop-prices.js';

const day = (text: string) => isoDateSchema.parse(text);
const TODAY = day('2027-01-10');

const cola: FollowedProduct = { name: 'Test Cola', priceIds: [1, 2], boughtAs: [] };
const flour: FollowedProduct = { name: 'Test Flour', priceIds: [3], boughtAs: [] };
const watchlist: Watchlist = {
  shops: ['netto', 'spar', 'fotex', 'meny', 'rema1000'],
  products: [cola, flour],
  notFollowed: [],
  weeklyBudget: null,
  weeklyPurchases: null,
};
const bought = (product: FollowedProduct, usuallyPaid: number): Supply => ({
  product,
  times: 3,
  lastBought: TODAY,
  usuallyPaid,
  habit: null,
});
const price = (
  productId: number,
  shop: ShopPrice['shop'],
  hundredths: number,
  fields: Partial<ShopPrice> = {},
): ShopPrice => ({ productId, shop, hundredths, multiBuy: null, offer: null, ...fields });

const until = (to: string) => ({ offer: { from: null, to: day(to) } });
const found = (supplies: readonly Supply[], prices: readonly ShopPrice[]) =>
  goodPrices(watchlist, supplies, prices, TODAY).map(({ price: p, usual }) => [
    p.shop,
    p.hundredths,
    usual.from,
    usual.hundredths,
  ]);

describe('a good price', () => {
  it('is a fifth below what the user usually pays', () => {
    const prices = [price(1, 'spar', 1200), price(1, 'netto', 1201)];
    expect(found([bought(cola, 1500)], prices)).toEqual([['spar', 1200, 'paid', 1500]]);
  });

  it('saves two kroner a piece at least', () => {
    expect(found([bought(cola, 500)], [price(1, 'spar', 301)])).toEqual([]);
    expect(found([bought(cola, 500)], [price(1, 'spar', 300)])).toHaveLength(1);
  });

  it('is measured against the normal prices in shops when it was never bought', () => {
    const prices = [
      price(3, 'spar', 800, until('2027-01-12')),
      price(3, 'netto', 1000),
      price(3, 'fotex', 1200),
    ];
    expect(found([], prices)).toEqual([['spar', 800, 'shops', 1100]]);
    // Nothing says what is normal.
    expect(found([], prices.slice(0, 1))).toEqual([]);
  });

  it('is in a shop of the note, and holds today', () => {
    const prices = [
      price(1, 'bilka', 100),
      price(1, 'spar', 100, until('2027-01-09')),
      price(1, 'meny', 100, { offer: { from: day('2027-01-11'), to: null } }),
      price(9, 'netto', 100),
    ];
    expect(found([bought(cola, 1500)], prices)).toEqual([]);
  });

  it('may take buying several', () => {
    const prices = [price(2, 'fotex', 1500, { multiBuy: { quantity: 4, hundredths: 4000 } })];
    expect(goodPriceLines(goodPrices(watchlist, [bought(cola, 1500)], prices, TODAY))).toEqual([
      '• Test Cola: 10.00 kr each if you buy 4 at Føtex. You usually pay 15.00 kr.',
    ]);
  });
});

describe('the price alert', () => {
  const good = (prices: readonly ShopPrice[], on = TODAY) =>
    goodPrices(watchlist, [bought(cola, 1500)], prices, on);

  it('has one line per product, with its three cheapest shops', () => {
    const prices = [
      price(1, 'netto', 1100),
      price(1, 'fotex', 1000),
      price(1, 'spar', 800, until('2027-01-31')),
      // The same shop lists it twice.
      price(2, 'spar', 900),
      price(1, 'meny', 1200),
      price(3, 'spar', 800, until('2027-01-31')),
      price(3, 'netto', 1200),
    ];
    expect(priceAlert(good(prices))).toBe(
      [
        '🏷️ New good prices, for your next trip',
        '• Test Cola: 8.00 kr at Spar until 31 January, 10.00 kr at Føtex, 11.00 kr at Netto. You usually pay 15.00 kr.',
        '• Test Flour: 8.00 kr at Spar until 31 January. Normally about 12.00 kr.',
      ].join('\n'),
    );
  });

  it('tells each offer once', () => {
    const yesterday = good([price(1, 'spar', 800)], day('2027-01-09'));
    const longer = good([price(1, 'spar', 800, until('2027-01-20'))]);
    expect(newlyGood(longer, yesterday)).toEqual([]);
    expect(priceAlert(newlyGood(longer, yesterday))).toBeNull();
    expect(newlyGood(good([price(1, 'spar', 700)]), yesterday)).toHaveLength(1);
    expect(newlyGood(good([price(1, 'fotex', 800)]), yesterday)).toHaveLength(1);
  });

  it('tells an offer on its first day, when the flyer came before it', () => {
    const flyer = [price(1, 'spar', 800, { offer: { from: TODAY, to: null } })];
    expect(newlyGood(good(flyer), good(flyer, day('2027-01-09')))).toHaveLength(1);
  });
});
