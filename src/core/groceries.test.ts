import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  type ListedPurchase,
  type Receipt,
  type ReceiptLine,
  type Store,
  describeStoreError,
  feesOf,
  parseStore,
  productsBought,
  purchasesToRead,
} from './groceries.js';
import { type IsoDate, isoDateSchema } from './iso-date.js';

const day = (raw: string): IsoDate => isoDateSchema.parse(raw);

const line = (productId: string, fields: Partial<ReceiptLine> = {}): ReceiptLine => ({
  productId,
  name: `Product ${productId}`,
  description: '1 pc.',
  group: 'Dairy',
  quantity: 1,
  hundredths: 1000,
  ...fields,
});

const receipt = (id: string, date: string, lines: readonly ReceiptLine[]): Receipt => ({
  store: 'nemlig',
  id,
  date: day(date),
  hundredths: lines.reduce((all, l) => all + l.hundredths, 0) + 2900,
  lines,
});

describe('purchasesToRead', () => {
  const listed = (id: string, date: string, charged = true): ListedPurchase => ({
    id,
    date: day(date),
    hundredths: 1,
    charged,
    linesAt: id,
  });
  const read = (
    purchases: readonly ListedPurchase[],
    stored: readonly string[],
    store: Store = 'nemlig',
  ) =>
    purchasesToRead(store, purchases, new Set(stored), isoDateSchema.parse('2026-12-30')).map(
      ({ id }) => id,
    );

  it('takes what is new and was delivered before today', () => {
    expect(
      read(
        [
          listed('tomorrow', '2026-12-31'),
          listed('today', '2026-12-30'),
          listed('yesterday', '2026-12-29'),
          listed('cancelled', '2026-12-29', false),
          listed('old', '2023-01-05'),
        ],
        [],
      ),
    ).toEqual(['yesterday', 'old']);
  });

  it('reads a stored one again for two weeks, in which it may be refunded', () => {
    const all = [listed('a', '2026-12-29'), listed('b', '2026-12-16'), listed('c', '2026-12-15')];
    expect(read(all, ['a', 'b', 'c'])).toEqual(['a', 'b']);
    // A till receipt is final.
    expect(read(all, ['a', 'c'], 'netto')).toEqual(['b']);
  });
});

describe('productsBought', () => {
  it('adds up a product over receipts, under its newest name, the dearest first', () => {
    const groups = productsBought([
      receipt('1', '2026-12-01', [
        line('milk', { name: 'Milk', quantity: 2, hundredths: 2400 }),
        line('beans', { group: 'Drinks', hundredths: 7900 }),
      ]),
      receipt('2', '2026-12-08', [
        line('milk', { name: 'Milk 1.5%', hundredths: 1200 }),
        // Twice on one receipt is one time.
        line('milk', { name: 'Milk 1.5%', hundredths: 1200 }),
        line('cheese', { quantity: 0.5, hundredths: 6000 }),
      ]),
    ]);
    expect(groups).toEqual([
      {
        group: 'Dairy',
        hundredths: 10_800,
        products: [
          {
            name: 'Product cheese',
            description: '1 pc.',
            times: 1,
            quantity: 0.5,
            hundredths: 6000,
          },
          { name: 'Milk 1.5%', description: '1 pc.', times: 2, quantity: 4, hundredths: 4800 },
        ],
      },
      {
        group: 'Drinks',
        hundredths: 7900,
        products: [
          { name: 'Product beans', description: '1 pc.', times: 1, quantity: 1, hundredths: 7900 },
        ],
      },
    ]);
  });

  it('accounts for every krone of the receipts', () => {
    const lines = fc.array(
      fc.record({
        productId: fc.constantFrom('a', 'b', 'c'),
        name: fc.constantFrom('A', 'B'),
        description: fc.constant(''),
        group: fc.constantFrom('Dairy', 'Drinks'),
        quantity: fc.integer({ min: 1, max: 9 }),
        hundredths: fc.integer({ min: 0, max: 100_000 }),
      }),
      { maxLength: 12 },
    );
    fc.assert(
      fc.property(fc.array(lines, { maxLength: 5 }), (carts) => {
        const receipts = carts.map((cart, i) => receipt(String(i), '2026-12-01', cart));
        const paid = receipts.reduce((all, r) => all + r.hundredths - feesOf(r), 0);
        const groups = productsBought(receipts);
        expect(groups.reduce((all, g) => all + g.hundredths, 0)).toBe(paid);
        for (const { products, hundredths } of groups) {
          expect(products.reduce((all, p) => all + p.hundredths, 0)).toBe(hundredths);
        }
      }),
    );
  });
});

it('calls what is no product a fee', () => {
  expect(feesOf(receipt('1', '2026-12-01', [line('a'), line('b')]))).toBe(2900);
});

it('knows its stores', () => {
  expect(parseStore('nemlig')).toBe('nemlig');
  expect(parseStore('netto')).toBe('netto');
  expect(parseStore('corner-shop')).toBeNull();
  expect(parseStore(undefined)).toBeNull();
});

it('says what a failure asks of the user', () => {
  expect(describeStoreError('nemlig', { kind: 'login-ended' })).toContain(
    'bun scripts/groceries.ts login nemlig',
  );
  expect(describeStoreError('nemlig', { kind: 'refused', status: 503 })).toBe(
    'nemlig.com answered HTTP 503',
  );
  expect(
    describeStoreError('nemlig', { kind: 'unreadable', what: 'order 1', issues: ['a x', 'b y'] }),
  ).toBe('nemlig.com: order 1 was not in the expected format: a x; b y');
});
