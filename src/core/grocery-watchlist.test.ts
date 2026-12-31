import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ALL_STORES, STORES } from './groceries.js';
import {
  describeWatchlistError,
  isNamedIn,
  parseWatchlist,
  priceIdsOf,
} from './grocery-watchlist.js';
import { ALL_SHOPS, SHOPS } from './shop-prices.js';

const NOTE = `---
title: Watchlist
---
Any text may stand here.
- also a line

## Shops
- Netto
- rema 1000

## Products

### Test Cola 1 L
- Prej: 11, 12
- Coop: TEST  COLA 1L
- Netto: 5700000000001

### Test Flour
- Prej: 13

## Not followed
- Coop: CARRIER BAG

## Weekly food budget
- 2,500 kr

## Weekly purchases in shops
- 4
`;

describe('the watchlist note', () => {
  it('is read into shops, products, what is left out and the goals', () => {
    expect(parseWatchlist(NOTE)).toEqual({
      ok: true,
      value: {
        shops: ['netto', 'rema1000'],
        products: [
          {
            name: 'Test Cola 1 L',
            priceIds: [11, 12],
            boughtAs: [
              { store: 'coop', name: 'test cola 1l' },
              { store: 'netto', name: '5700000000001' },
            ],
          },
          { name: 'Test Flour', priceIds: [13], boughtAs: [] },
        ],
        notFollowed: [{ store: 'coop', name: 'carrier bag' }],
        weeklyBudget: 250_000,
        weeklyPurchases: 4,
      },
    });
  });

  it('may leave any section out, or empty', () => {
    const empty = {
      shops: [],
      products: [],
      notFollowed: [],
      weeklyBudget: null,
      weeklyPurchases: null,
    };
    expect(parseWatchlist('Only text')).toEqual({ ok: true, value: empty });
    expect(parseWatchlist('## Shops\n## Weekly food budget\n')).toEqual({ ok: true, value: empty });
  });

  it.each([
    ['2500', 250_000],
    ['2.500 kr.', 250_000],
    ['12,000', 1_200_000],
  ])('reads the budget %s', (amount, weeklyBudget) => {
    expect(parseWatchlist(`## Weekly food budget\n- ${amount}`)).toMatchObject({
      value: { weeklyBudget },
    });
  });

  it.each([
    ['4', 4],
    ['1 purchase', 1],
    ['12 Purchases', 12],
  ])('reads the purchases %s', (count, weeklyPurchases) => {
    expect(parseWatchlist(`## Weekly purchases in shops\n- ${count}`)).toMatchObject({
      value: { weeklyPurchases },
    });
  });

  it.each([
    ['## Sweets', 1, '"Sweets" is not one of Shops'],
    ['## Shops\n- Corner Shop', 2, '"Corner Shop" is not one of'],
    ['## Shops\nNetto', 2, 'a line that starts with "- "'],
    ['## Shops\n### Netto', 2, 'a line that starts with "- "'],
    ['## Products\n- Prej: 1', 2, '"### product" first'],
    ['## Products\n### A\n- Prej: one', 3, 'Prej: number'],
    ['## Products\n### A\n- Prej: 0', 3, 'Prej: number'],
    ['## Products\n### A\n- Corner Shop: COLA', 3, 'name on the receipt'],
    ['## Products\n### A\n- Coop:  ', 3, 'name on the receipt'],
    ['## Products\n### A', 2, '"A" has no line under it'],
    ['## Products\n### A\n- Prej: 1\n### a\n- Prej: 2', 4, 'also under "A"'],
    ['## Products\n### A\n- Prej: 1\n### B\n- Prej: 1', 5, 'also under "A"'],
    ['## Products\n### A\n- Coop: X\n## Not followed\n- coop: x', 5, 'also under "A"'],
    ['## Not followed\n- CARRIER BAG', 2, 'name on the receipt'],
    ['## Weekly food budget\n- a lot', 2, 'an amount such as'],
    ['## Weekly food budget\n- 0', 2, 'an amount such as'],
    ['## Weekly food budget\n- 25.5', 2, 'an amount such as'],
    ['## Weekly food budget\n- 1\n- 2', 3, 'one amount only'],
    ['## Weekly purchases in shops\n- few', 2, 'a number such as'],
    ['## Weekly purchases in shops\n- 0', 2, 'a number such as'],
    ['## Weekly purchases in shops\n- 400 kr', 2, 'a number such as'],
    ['## Weekly purchases in shops\n- 4\n- 5', 3, 'one number only'],
  ])('names the line to mend: %j', (note, line, words) => {
    const parsed = parseWatchlist(note);
    if (parsed.ok) throw new Error('was read');
    expect(describeWatchlistError(parsed.error)).toMatch(
      new RegExp(`^personal/finance/grocery-watchlist.md: line ${line}: `),
    );
    expect(describeWatchlistError(parsed.error)).toContain(words);
  });

  it('names every line, not only the first', () => {
    expect(parseWatchlist('## Shops\n- A\n- B')).toMatchObject({
      error: { problems: [{ line: 2 }, { line: 3 }] },
    });
  });

  it('says that the note is missing', () => {
    expect(describeWatchlistError({ kind: 'missing' })).toContain('has no note');
  });

  it('gives back every shop and product that was written', () => {
    const name = fc.stringMatching(/^[A-Z][A-Z0-9 ,%]{0,12}[A-Z0-9]$/);
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.constantFrom(...ALL_SHOPS)),
        fc.uniqueArray(
          fc.record({
            name,
            id: fc.integer({ min: 1, max: 999_999 }),
            store: fc.constantFrom(...ALL_STORES),
          }),
          { selector: (p) => p.name.replace(/\s+/g, ' ').toLowerCase() },
        ),
        (shops, products) => {
          fc.pre(new Set(products.map(({ id }) => id)).size === products.length);
          const note = [
            '## Shops',
            ...shops.map((shop) => `- ${SHOPS[shop]}`),
            '## Products',
            ...products.flatMap((p) => [
              `### ${p.name}`,
              `- Prej: ${p.id}`,
              `- ${STORES[p.store]}: ${p.name}`,
            ]),
          ].join('\n');
          const parsed = parseWatchlist(note);
          if (!parsed.ok) throw new Error(describeWatchlistError(parsed.error));
          expect(new Set(parsed.value.shops)).toEqual(new Set(shops));
          expect(priceIdsOf(parsed.value)).toEqual(products.map(({ id }) => id));
          for (const [i, { boughtAs }] of parsed.value.products.entries()) {
            const written = products[i];
            if (written === undefined) throw new Error('one too many');
            const line = { productId: '1', name: written.name };
            expect(isNamedIn(boughtAs, written.store, line)).toBe(true);
          }
        },
      ),
    );
  });
});

it('finds a receipt line by its number or its name, in its own store only', () => {
  const names = [
    { store: 'netto', name: '57001' },
    { store: 'coop', name: 'test cola' },
  ] as const;
  expect(isNamedIn(names, 'netto', { productId: '57001', name: 'ANY' })).toBe(true);
  expect(isNamedIn(names, 'coop', { productId: 'TEST COLA', name: 'Test  Cola' })).toBe(true);
  expect(isNamedIn(names, 'netto', { productId: '2', name: 'TEST COLA' })).toBe(false);
  expect(isNamedIn(names, 'coop', { productId: '2', name: 'TEST COLA ZERO' })).toBe(false);
});
