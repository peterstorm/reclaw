import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { FollowedProduct, Watchlist } from './grocery-watchlist.js';
import { type Supply, addDays } from './household-supply.js';
import { isoDateSchema } from './iso-date.js';
import type { Shop, ShopPrice } from './shop-prices.js';
import { type Need, planTrip, runningLow } from './shopping-trip.js';

const TODAY = isoDateSchema.parse('2027-01-10');
const SHOPS: readonly Shop[] = ['netto', 'rema1000', 'spar'];

const product = (id: number): FollowedProduct => ({
  name: `Product ${id}`,
  priceIds: [id],
  boughtAs: [],
});
const supply = (id: number, habit: Supply['habit'] = null): Supply => ({
  product: product(id),
  times: 3,
  lastBought: TODAY,
  usuallyPaid: 1000,
  habit,
});
const price = (productId: number, shop: Shop, hundredths: number): ShopPrice => ({
  productId,
  shop,
  hundredths,
  multiBuy: null,
  offer: null,
});

describe('what is running low', () => {
  it('runs out within a week, the first to do so first, with enough for a week', () => {
    const supplies = [
      supply(1, { perWeek: 0.2, runsOut: addDays(TODAY, 7) }),
      supply(2, { perWeek: 1.5, runsOut: addDays(TODAY, -3) }),
      supply(3, { perWeek: 1, runsOut: addDays(TODAY, 8) }),
      supply(4),
    ];
    expect(
      runningLow(supplies, TODAY).map(({ supply: s, pieces }) => [s.product.name, pieces]),
    ).toEqual([
      ['Product 2', 2],
      ['Product 1', 1],
    ]);
  });
});

/** Shops and prices of the plan, as `netto: 1=1000`. */
const plan = (ids: readonly number[], prices: readonly ShopPrice[], pieces = 1) => {
  const needs: readonly Need[] = ids.map((id) => ({ supply: supply(id), pieces }));
  const watchlist: Watchlist = {
    shops: SHOPS,
    products: needs.map((need) => need.supply.product),
    notFollowed: [],
    weeklyBudget: null,
    weeklyPurchases: null,
  };
  const trip = planTrip(needs, watchlist, prices, TODAY);
  const idOf = (need: Need) => need.supply.product.priceIds[0];
  return {
    trip,
    stops: trip.stops.map(
      ({ shop, items }) =>
        `${shop}: ${items.map(({ need, hundredths }) => `${idOf(need)}=${hundredths}`).join(' ')}`,
    ),
    elsewhere: trip.elsewhere.map(({ need, cheapest }) => [idOf(need), cheapest?.shop ?? null]),
  };
};

describe('the trip', () => {
  it('goes to the shop with the most of the list, then to the cheapest', () => {
    const prices = [
      price(1, 'spar', 100),
      price(1, 'netto', 1000),
      price(2, 'netto', 1000),
      price(1, 'rema1000', 900),
      price(2, 'rema1000', 1000),
    ];
    expect(plan([1, 2], prices).stops).toEqual(['rema1000: 1=900 2=1000']);
  });

  it('names a shop where a thing is clearly cheaper', () => {
    const needs = [price(1, 'netto', 1000), price(2, 'netto', 1000), price(1, 'spar', 500)];
    const { trip } = plan([1, 2], [...needs, price(2, 'rema1000', 501)]);
    expect(trip.stops[0]?.items.map(({ cheaper }) => cheaper?.shop ?? null)).toEqual([
      'spar',
      null,
    ]);
  });

  it.each([
    ['24.99 kr saved', 5001, ['netto: 1=7500 2=1000']],
    ['25 kr saved', 5000, ['netto: 2=1000', 'spar: 1=5000']],
  ])('has a second shop when it is worth it: %s', (_, atSpar, stops) => {
    const prices = [price(1, 'netto', 7500), price(2, 'netto', 1000), price(1, 'spar', atSpar)];
    expect(plan([1, 2], prices).stops).toEqual(stops);
  });

  it('has a second shop for two things that the first does not have, not for one', () => {
    const inNetto = [1, 2, 3].map((id) => price(id, 'netto', 1000));
    const one = plan([1, 2, 3, 4], [...inNetto, price(4, 'spar', 700)]);
    expect(one.stops).toEqual(['netto: 1=1000 2=1000 3=1000']);
    expect(one.elsewhere).toEqual([[4, 'spar']]);
    const two = [...inNetto, price(4, 'spar', 700), price(5, 'spar', 700)];
    expect(plan([1, 2, 3, 4, 5], two).stops).toEqual([
      'netto: 1=1000 2=1000 3=1000',
      'spar: 4=700 5=700',
    ]);
  });

  it('counts all the pieces', () => {
    expect(plan([1], [price(1, 'netto', 1000)], 3).stops).toEqual(['netto: 1=3000']);
  });

  it('goes nowhere when no price is known', () => {
    expect(plan([1], [])).toMatchObject({ stops: [], elsewhere: [[1, null]] });
    expect(plan([], [price(1, 'netto', 1000)])).toMatchObject({ stops: [], elsewhere: [] });
  });

  it('has each thing once, in two shops at most, and never dearer than the only shop would be', () => {
    const anyPrice = fc.record({
      productId: fc.integer({ min: 1, max: 5 }),
      shop: fc.constantFrom(...SHOPS),
      hundredths: fc.integer({ min: 100, max: 10_000 }),
    });
    fc.assert(
      fc.property(
        fc.uniqueArray(anyPrice, { selector: (p) => `${p.productId}${p.shop}` }),
        (some) => {
          const prices = some.map((p) => price(p.productId, p.shop, p.hundredths));
          const { trip } = plan([1, 2, 3, 4, 5], prices);
          const items = trip.stops.flatMap((stop) => stop.items);
          const all = [...items, ...trip.elsewhere].map(({ need }) => need.supply.product.name);
          expect(all.sort()).toEqual([1, 2, 3, 4, 5].map((id) => `Product ${id}`));
          expect(trip.stops.length).toBeLessThanOrEqual(2);
          for (const stop of trip.stops) expect(stop.items).not.toEqual([]);
          for (const shop of SHOPS) {
            const there = prices.filter((p) => p.shop === shop);
            expect(there.length).toBeLessThanOrEqual(items.length);
            if (there.length === items.length && trip.stops.length === 1)
              expect(items.reduce((sum, i) => sum + i.hundredths, 0)).toBeLessThanOrEqual(
                there.reduce((sum, p) => sum + p.hundredths, 0),
              );
          }
        },
      ),
    );
  });
});
