import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Receipt, Store } from './groceries.js';
import type { FollowedProduct, ReceiptName, Watchlist } from './grocery-watchlist.js';
import { addDays } from './household-supply.js';
import { isoDateSchema } from './iso-date.js';
import type { StoreProduct } from './meals.js';
import {
  type LowItem,
  type LowNeeds,
  type RunningLow,
  hasLow,
  lowAtStore,
  lowCost,
  lowIn,
  lowLines,
  lowNeeds,
} from './running-low.js';

const TODAY = isoDateSchema.parse('2027-01-10');
const receipt = (daysAgo: number, store: Store, productId: string, name = productId): Receipt => ({
  store,
  id: `${store} ${daysAgo} ${productId}`,
  date: addDays(TODAY, -daysAgo),
  hundredths: 2000,
  lines: [{ productId, name, description: '', group: '', quantity: 1, hundredths: 2000 }],
});
/** Bought every ten days, the last time so long ago. Oldest first. */
const habit = (name: string, last = 12): readonly Receipt[] =>
  [last + 20, last + 10, last].map((daysAgo) => receipt(daysAgo, 'coop', name));
const follow = (name: string, ...boughtAs: readonly ReceiptName[]): FollowedProduct => ({
  name,
  priceIds: [],
  boughtAs: [{ store: 'coop', name }, ...boughtAs],
});
const at = (name: string): ReceiptName => ({ store: 'nemlig', name });
const watchlist = (...products: readonly FollowedProduct[]): Watchlist => ({
  shops: [],
  products,
  notFollowed: [],
  weeklyBudget: null,
  weeklyPurchases: null,
});
const numbersOf = ({ numbered }: LowNeeds) => numbered.map(({ productId }) => productId);

describe('the number of what runs low', () => {
  it('is the one in the note, also when another one was ordered', () => {
    const needs = lowNeeds(
      watchlist(follow('oats', at('test oats'), at('501'), at('502'))),
      [receipt(40, 'nemlig', '900', 'Test Oats'), ...habit('oats')],
      TODAY,
    );
    expect(numbersOf(needs)).toEqual(['501']);
  });

  it('is that of the newest order when the note only has its name', () => {
    const receipts = [
      receipt(400, 'nemlig', '900', 'Test Oats'),
      receipt(300, 'nemlig', '901', 'TEST OATS'),
      receipt(290, 'nemlig', '902', 'Other oats'),
      receipt(280, 'netto', '903', 'Test Oats'),
      receipt(270, 'nemlig', 'gift-1', 'Test Oats'),
      ...habit('oats'),
    ];
    const needs = lowNeeds(watchlist(follow('oats', at('test oats'))), receipts, TODAY);
    expect(numbersOf(needs)).toEqual(['901']);
  });

  it('is missing when neither has it, and what does not run low is left out', () => {
    const products = watchlist(
      follow('oats'),
      follow('rice', at('501')),
      follow('salt', at('502')),
    );
    const needs = lowNeeds(products, [...habit('oats'), ...habit('rice', 1)], TODAY);
    expect(needs).toEqual({ numbered: [], unnumbered: ['oats'], later: [] });
  });

  it('is asked for ten products at most, those that run out first', () => {
    const names = Array.from({ length: 12 }, (_, i) => `product ${i}`);
    const receipts = names.flatMap((name, i) => habit(name, 24 - i));
    const products = names.map((name, i) => follow(name, at(String(500 + i))));
    const needs = lowNeeds(watchlist(...products.toReversed()), receipts, TODAY);
    expect(numbersOf(needs)).toEqual(Array.from({ length: 10 }, (_, i) => String(500 + i)));
    expect(needs.later).toEqual(['product 10', 'product 11']);
  });

  it('makes an order count as a purchase, so that it is not suggested again', () => {
    const products = watchlist(follow('oats', at('501')));
    expect(numbersOf(lowNeeds(products, habit('oats'), TODAY))).toEqual(['501']);
    const ordered = [...habit('oats'), receipt(1, 'nemlig', '501', 'Any name')];
    expect(numbersOf(lowNeeds(products, ordered, TODAY))).toEqual([]);
  });
});

const product = (id: string, fields: Partial<StoreProduct> = {}): StoreProduct => ({
  id,
  name: `Test ${id}`,
  size: '1,50 l / ex. pant / Brand',
  hundredths: 1800,
  available: true,
  organic: false,
  spice: false,
  ...fields,
});
const need = (name: string, pieces: number, usuallyPaid = 1400): LowItem['need'] => ({
  pieces,
  supply: { product: follow(name), times: 3, lastBought: TODAY, usuallyPaid, habit: null },
});
const read = (fields: Partial<Extract<RunningLow, { kind: 'read' }>> = {}): RunningLow => ({
  kind: 'read',
  items: [],
  unavailable: [],
  unknown: [],
  inBasket: [],
  unnumbered: [],
  later: [],
  ...fields,
});

it('is offered unless the store has none or the basket has enough', () => {
  const needs: LowNeeds = {
    numbered: ['1', '2', '3', '4', '5'].map((productId) => ({
      productId,
      need: need(`product ${productId}`, 2),
    })),
    unnumbered: ['oats'],
    later: ['rice'],
  };
  const products = [product('1'), product('2', { available: false }), product('4'), product('5')];
  const basket = {
    lines: [
      { productId: '4', name: '', packs: 2 },
      { productId: '5', name: '', packs: 1 },
    ],
  };
  const low = lowAtStore(needs, products, basket);
  expect(low).toMatchObject({
    items: [{ product: { id: '1' } }, { product: { id: '5' } }],
    unavailable: ['product 2'],
    unknown: [{ productId: '3', need: { supply: { product: { name: 'product 3' } } } }],
    inBasket: ['product 4'],
    unnumbered: ['oats'],
    later: ['rice'],
  });
  expect(lowCost(low)).toBe(7200);
});

describe('the part of the message', () => {
  it('has amounts, prices beside the usual ones, and what cannot come along', () => {
    const low = read({
      items: [
        { need: need('Cola 1.5 L', 2), product: product('1') },
        { need: need('Bread, sliced', 1, 1800), product: product('2', { size: '' }) },
      ],
      unavailable: ['Milk'],
      unknown: [{ need: need('Tea', 1), productId: '77' }],
      inBasket: ['Bananas, a bag', 'Oats'],
      later: ['Rice'],
      unnumbered: ['Salt'],
    });
    expect(lowLines(low)).toEqual([
      '',
      '🧺 Probably running low, to add to the same order',
      '• 2 × Cola 1.5 L: 36 kr, usually 28 kr (Test 1, 1,50 l, no. 1)',
      '• 1 × Bread, sliced: 18 kr (Test 2, no. 2)',
      'About 54 kr together.',
      'Not at nemlig.com today: Milk',
      'nemlig.com has no product with this number, ask me to find it: Tea (77)',
      'In the basket already: Bananas, a bag; Oats',
      'Also low, for another time: Rice',
      'No nemlig.com number in your note yet, ask me to find it: Salt',
    ]);
  });

  it('is nothing when nothing runs low, but never when it could not be read', () => {
    expect(lowLines(read())).toEqual([]);
    const unread: RunningLow = { kind: 'unread', reason: 'HTTP 503' };
    expect(lowLines(unread).join()).toContain('could not be read this time: HTTP 503');
    expect([hasLow(unread), lowCost(unread), hasLow(read({ unnumbered: ['Salt'] }))]).toEqual([
      false,
      0,
      false,
    ]);
    expect(lowLines(read({ unnumbered: ['Salt'] })).join()).not.toContain('About');
  });

  it('is read back as it was offered, whatever the names and prices are', () => {
    const name = fc.stringMatching(/^[\p{L}\d][\p{L}\d .,:%×()-]{0,30}[\p{L}\d)]$/u);
    const item = fc.record({
      name,
      atStore: name,
      id: fc.integer({ min: 1, max: 9_999_999 }).map(String),
      pieces: fc.integer({ min: 1, max: 120 }),
      hundredths: fc.integer({ min: 0, max: 900_000 }),
      usuallyPaid: fc.integer({ min: 1, max: 900_000 }),
    });
    fc.assert(
      fc.property(fc.array(item, { maxLength: 10 }), (some) => {
        const items = some.map((s) => ({
          need: need(s.name, s.pieces, s.usuallyPaid),
          product: product(s.id, { name: s.atStore, hundredths: s.hundredths, size: '' }),
        }));
        const lines = lowLines(read({ items, unnumbered: ['Salt'] }));
        const spaced = (text: string) => text.replace(/\s+/g, ' ');
        expect(lowIn(lines.join('\n'))).toEqual(
          some.map((s) => ({
            productId: s.id,
            packs: s.pieces,
            name: spaced(s.name),
            atStore: spaced(s.atStore),
          })),
        );
      }),
    );
  });

  it('is not found in the other lines of a food plan', () => {
    const others = [
      '• With burgers: Friday 12-17, 11 kr, order by Thursday at midnight',
      '• nemlig.com delivers from 500 kr of products.',
      '• 0 × Cola: 36 kr (Test, no. 1)',
      '1. Dish: 45 min, about 180 kr for 8 portions (x, no. 5)',
    ];
    expect(lowIn(others.join('\n'))).toEqual([]);
  });
});
