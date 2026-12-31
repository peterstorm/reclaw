import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Receipt, Store } from './groceries.js';
import type { FollowedProduct, Watchlist } from './grocery-watchlist.js';
import { addDays, suggestions, supplies } from './household-supply.js';
import { isoDateSchema } from './iso-date.js';

const day = (text: string) => isoDateSchema.parse(text);
const TODAY = day('2027-01-31');

const cola: FollowedProduct = {
  name: 'Test Cola',
  priceIds: [1],
  boughtAs: [
    { store: 'coop', name: 'test cola' },
    { store: 'netto', name: '57001' },
  ],
};
const watchlist = (fields: Partial<Watchlist> = {}): Watchlist => ({
  shops: ['netto'],
  products: [cola],
  notFollowed: [],
  weeklyBudget: null,
  weeklyPurchases: null,
  ...fields,
});

type Named = { readonly store?: Store; readonly name?: string; readonly productId?: string };

let ids = 0;
const receipt = (
  date: string,
  pieces = 1,
  each = 1500,
  { store = 'coop', name = 'TEST COLA', productId = name }: Named = {},
): Receipt => {
  const hundredths = pieces * each;
  const line = { productId, name, description: '', group: '', quantity: pieces, hundredths };
  ids += 1;
  return { store, id: String(ids), date: day(date), hundredths, lines: [line] };
};
const supply = (receipts: readonly Receipt[]) => supplies(watchlist(), receipts, TODAY)[0];

describe('the supply of a product', () => {
  it('adds up the stores and says when it runs out', () => {
    const bought = [
      receipt('2027-01-04', 2),
      receipt('2027-01-11', 2, 1000, { store: 'netto', name: 'COLA', productId: '57001' }),
      // Four last, at two a week, for two weeks.
      receipt('2027-01-18', 4),
    ];
    expect(supply(bought)).toEqual({
      product: cola,
      times: 3,
      lastBought: '2027-01-18',
      usuallyPaid: 1500,
      habit: { perWeek: 2, runsOut: '2027-02-01' },
    });
  });

  it('is unknown for what was not bought in the last half year', () => {
    expect(supply([])).toBeUndefined();
    expect(supply([receipt('2026-08-03')])).toBeUndefined();
    expect(supply([receipt('2026-08-04')])).toMatchObject({ times: 1 });
    expect(supply([receipt('2027-01-04', 1, 1500, { name: 'OTHER' })])).toBeUndefined();
  });

  it('is no habit after two days, however much was bought', () => {
    const twice = [receipt('2027-01-04'), receipt('2027-01-04'), receipt('2027-01-11')];
    expect(supply(twice)).toMatchObject({ times: 2, habit: null });
  });

  it('is no habit any more after three of its usual gaps', () => {
    const every10Days = (last: string) =>
      supply([receipt(addDays(day(last), -20)), receipt(addDays(day(last), -10)), receipt(last)]);
    expect(every10Days('2027-01-01')?.habit).not.toBeNull();
    expect(every10Days('2026-12-31')?.habit).toBeNull();
  });

  it('keeps what was bought on days in a row for three weeks', () => {
    const daily = [receipt('2027-01-08'), receipt('2027-01-09'), receipt('2027-01-10')];
    expect(supply(daily)?.habit).not.toBeNull();
    expect(supply(daily.map((r) => ({ ...r, date: addDays(r.date, -1) })))?.habit).toBeNull();
  });

  it('does not count what was returned, nor its price', () => {
    const bought = [
      receipt('2027-01-04', 1),
      receipt('2027-01-11', 1, 9000),
      receipt('2027-01-11', -1, 9000),
      receipt('2027-01-12', 1),
      receipt('2027-01-20', 1),
    ];
    expect(supply(bought)).toMatchObject({ times: 3, usuallyPaid: 1500 });
  });

  it('takes no price from a line without pieces', () => {
    const fee = receipt('2027-01-20', 1, 900);
    const lines = fee.lines.map((line) => ({ ...line, quantity: 0 }));
    expect(supply([receipt('2027-01-04'), { ...fee, lines }])?.usuallyPaid).toBe(1500);
  });

  it('takes the usual price from the last ten purchases', () => {
    const old = Array.from({ length: 20 }, () => receipt('2026-12-01', 1, 900));
    const recent = Array.from({ length: 10 }, () => receipt('2027-01-10', 1, 1700));
    expect(supply([...old, ...recent])?.usuallyPaid).toBe(1700);
  });

  it('runs out later the more was bought last, and never before that day', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 20 }),
        fc.integer({ min: 1, max: 20 }),
        fc.integer({ min: 1, max: 20 }),
        (before, last, more) => {
          const runsOut = (pieces: number) =>
            supply([
              receipt('2027-01-02', before),
              receipt('2027-01-12', before),
              receipt('2027-01-22', pieces),
            ])?.habit?.runsOut ?? '';
          expect(runsOut(last) >= '2027-01-22').toBe(true);
          expect(runsOut(last + more) >= runsOut(last)).toBe(true);
        },
      ),
    );
  });

  it('does not depend on the order of the receipts', () => {
    const bought = [receipt('2027-01-04', 2, 900), receipt('2027-01-11'), receipt('2027-01-20', 3)];
    fc.assert(
      fc.property(fc.shuffledSubarray(bought, { minLength: 3 }), (shuffled) => {
        expect(supply(shuffled)).toEqual(supply(bought));
      }),
    );
  });
});

describe('suggestions', () => {
  const often = (name: string, days: readonly string[]) =>
    days.map((date) => receipt(date, 1, 1000, { name }));

  it('names what is bought again and again and is not in the note', () => {
    const receipts = [
      ...often('TEST BREAD', ['2027-01-04', '2027-01-11', '2027-01-18']),
      ...often('TEST RICE', ['2027-01-01', '2027-01-04', '2027-01-11', '2027-01-18']),
      ...often('TEST SALT', ['2027-01-11', '2027-01-18']),
      ...often('BAG', ['2027-01-04', '2027-01-11', '2027-01-18']),
      ...often('TEST COLA', ['2027-01-04', '2027-01-11', '2027-01-18']),
      ...often('TEST ICE', ['2026-08-04', '2026-08-11', '2026-08-18']),
    ];
    const list = watchlist({ notFollowed: [{ store: 'coop', name: 'bag' }] });
    expect(suggestions(list, receipts, TODAY)).toEqual([
      { as: 'Coop: TEST RICE', times: 4 },
      { as: 'Coop: TEST BREAD', times: 3 },
    ]);
  });
});
