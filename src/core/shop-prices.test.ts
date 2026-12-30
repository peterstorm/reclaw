import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { isoDateSchema } from './iso-date.js';
import {
  type PriceError,
  type ShopPrice,
  costOf,
  describePriceError,
  exactKroner,
  holdsOn,
  median,
  priceEach,
} from './shop-prices.js';

const day = (text: string) => isoDateSchema.parse(text);
const price = (fields: Partial<ShopPrice> = {}): ShopPrice => ({
  productId: 1,
  shop: 'netto',
  hundredths: 1800,
  multiBuy: null,
  offer: null,
  ...fields,
});

describe('a shop price', () => {
  it.each([
    ['a normal price', null, true],
    ['an offer without days', { from: null, to: null }, true],
    ['the first day', { from: day('2027-01-10'), to: null }, true],
    ['the last day', { from: null, to: day('2027-01-10') }, true],
    ['the day before', { from: day('2027-01-11'), to: null }, false],
    ['the day after', { from: null, to: day('2027-01-09') }, false],
  ])('holds or not: %s', (_, offer, holds) => {
    expect(holdsOn(price({ offer }), day('2027-01-10'))).toBe(holds);
  });

  it('is what one piece costs at best', () => {
    expect(priceEach(price())).toBe(1800);
    expect(priceEach(price({ multiBuy: { quantity: 3, hundredths: 5000 } }))).toBe(1667);
    expect(priceEach(price({ multiBuy: { quantity: 2, hundredths: 4000 } }))).toBe(1800);
  });

  it('uses a multi-buy as often as it fits', () => {
    const deal = price({ multiBuy: { quantity: 4, hundredths: 6000 } });
    expect([1, 4, 5, 8].map((pieces) => costOf(deal, pieces))).toEqual([1800, 6000, 7800, 12_000]);
  });

  it('never costs more than single pieces, nor less than the best piece price', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 100, max: 20_000 }),
        fc.option(
          fc.record({
            quantity: fc.integer({ min: 2, max: 6 }),
            hundredths: fc.integer({ min: 100, max: 50_000 }),
          }),
        ),
        fc.integer({ min: 1, max: 30 }),
        (hundredths, multiBuy, pieces) => {
          const cost = costOf(price({ hundredths, multiBuy }), pieces);
          expect(cost).toBeLessThanOrEqual(pieces * hundredths);
          // Half an øre a piece is lost in rounding.
          expect(cost).toBeGreaterThanOrEqual(
            pieces * (priceEach(price({ hundredths, multiBuy })) - 0.5),
          );
        },
      ),
    );
  });
});

it('writes øre, since a fifth off a yoghurt is less than two kroner', () => {
  expect(exactKroner(1450)).toBe('14.50 kr');
});

it.each([
  [[], null],
  [[5], 5],
  [[9, 1, 5], 5],
  [[1, 2, 3, 9], 3],
])('takes the middle of %j', (values, middle) => {
  expect(median(values)).toBe(middle);
});

it.each<[PriceError, string]>([
  [{ kind: 'no-key' }, 'no key'],
  [{ kind: 'spent' }, 'used up'],
  [{ kind: 'refused', status: 401 }, '401'],
  [{ kind: 'unreachable', message: 'timed out' }, 'timed out'],
  [{ kind: 'unreadable', issues: ['products.0.id'] }, 'products.0.id'],
])('says what is wrong: %j', (error, words) => {
  expect(describePriceError(error)).toContain(words);
});
