import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { isoDateSchema } from './iso-date.js';
import { describeNoteError, parseCategoryNote } from './spending-categories.js';
import {
  covers,
  dayAfter,
  monthBefore,
  monthOf,
  parseMonth,
  spendingByCategory,
} from './spending.js';

const parsed = parseCategoryNote(`
## Groceries in shops
- Corner Shop
- Village Store
## Takeaway and cafés
- Noodle Bar
## Transport
- Bus
## Savings
- Rainy Day
`);
if (!parsed.ok) throw new Error(describeNoteError(parsed.error));
const RULES = parsed.value;
const day = (raw: string) => isoDateSchema.parse(raw);

describe('months', () => {
  it('knows their first and last day', () => {
    expect(parseMonth('2028-02')).toEqual({ from: '2028-02-01', to: '2028-02-29' });
    expect(monthBefore('2027-01-04')).toEqual({ from: '2026-12-01', to: '2026-12-31' });
    expect(monthBefore('2027-03-31')).toEqual({ from: '2027-02-01', to: '2027-02-28' });
  });

  it.each(['2027-13', '2027', '2027-02-01', 'February', ''])('refuses %j', (raw) => {
    expect(parseMonth(raw)).toBeNull();
  });
});

describe('spendingByCategory', () => {
  const line = (payee: string, hundredths: number, currency = 'DKK') => ({
    payee,
    hundredths,
    currency,
    count: 1,
  });

  it('groups payees, largest group first, and keeps currencies and unknown payees apart', () => {
    const groups = spendingByCategory(
      [
        line('Corner Shop', 500),
        line('Who Knows', 400),
        line('Village Store', 100),
        line('Bus', 50, 'EUR'),
        line('Bus', 20),
      ],
      RULES,
    );
    expect(groups.map((g) => [g.category, g.currency, g.hundredths, g.count])).toEqual([
      ['groceries', 'DKK', 600, 2],
      [null, 'DKK', 400, 1],
      ['transport', 'EUR', 50, 1],
      ['transport', 'DKK', 20, 1],
    ]);
  });

  it('loses no payee and no krone', () => {
    const payees = fc.uniqueArray(
      fc.record({
        payee: fc.constantFrom('Corner Shop', 'Bus', 'Who Knows', 'Noodle Bar', 'Rainy Day'),
        currency: fc.constantFrom('DKK', 'EUR'),
        hundredths: fc.integer({ min: 1, max: 1_000_000 }),
        count: fc.integer({ min: 1, max: 40 }),
      }),
      { selector: (l) => `${l.currency}${l.payee}` },
    );
    fc.assert(
      fc.property(payees, (lines) => {
        const groups = spendingByCategory(lines, RULES);
        expect(new Set(groups.flatMap((g) => g.payees))).toEqual(new Set(lines));
        const sum = (of: readonly { hundredths: number }[]) =>
          of.reduce((all, one) => all + one.hundredths, 0);
        expect(sum(groups)).toBe(sum(lines));
      }),
    );
  });
});

describe('the days after and around a day', () => {
  it('crosses the end of a month and a year', () => {
    expect(dayAfter(day('2028-02-28'))).toBe('2028-02-29');
    expect(dayAfter(day('2026-12-31'))).toBe('2027-01-01');
    expect(monthOf(day('2027-02-28'))).toEqual({ from: '2027-02-01', to: '2027-02-28' });
  });
});

describe('what the ledger covers', () => {
  const january = { from: day('2027-01-01'), to: day('2027-01-31'), readBy: day('2027-02-01') };
  it.each([
    ['from its first day to a read after the last', '2027-01-01', '2027-02-01', [], true],
    [
      'with an account lost outside of it',
      '2026-05-01',
      '2027-02-09',
      ['2026-12-31', '2027-02-01'],
      true,
    ],
    ['not when the ledger starts later', '2027-01-02', '2027-02-01', [], false],
    ['not when the ledger is empty', undefined, '2027-02-01', [], false],
    ['not when an account is behind', '2027-01-01', '2027-01-31', [], false],
    ['not when an account was never read', '2027-01-01', null, [], false],
    [
      'not when an account was lost on its last day',
      '2027-01-01',
      '2027-02-01',
      ['2027-01-31'],
      false,
    ],
  ])('%s', (_, firstDay, readThrough, lost, expected) => {
    const reads = {
      readThrough: readThrough === null ? null : day(readThrough),
      lost: lost.map(day),
    };
    expect(covers(january, reads, firstDay)).toBe(expected);
  });
});
