import { describe, expect, it } from 'vitest';
import type { LedgerTransaction } from './bank.js';
import { isoDateSchema } from './iso-date.js';
import { describeNoteError, parseCategoryNote } from './spending-categories.js';
import { coverageOf } from './spending.js';
import { weekFigures, weeksSince } from './week-figures.js';

const day = (raw: string) => isoDateSchema.parse(raw);
const parsed = parseCategoryNote(`
## Groceries in shops
- Corner Shop
## Groceries delivered
- Box Delivery
## Takeaway and cafés
- Burger Bar
## Transport
- Bus
`);
if (!parsed.ok) throw new Error(describeNoteError(parsed.error));
const rules = parsed.value;

const paid = (
  counterparty: string,
  kroner: number,
  date: string,
  fields: Partial<LedgerTransaction> = {},
): LedgerTransaction => ({
  key: `${counterparty} ${date}`,
  accountId: 'a',
  state: 'booked',
  date,
  hundredths: -kroner * 100,
  currency: 'DKK',
  counterparty,
  text: '',
  mcc: null,
  ...fields,
});

/** Monday to Sunday, and the Monday after it. */
const WEEK = { from: day('2027-02-01'), to: day('2027-02-07') };
const MONDAY = day('2027-02-08');
const EARLY = day('2027-01-01');

describe('the food of a week', () => {
  const figures = (fields: Partial<Parameters<typeof weekFigures>[1]> = {}) =>
    weekFigures(WEEK, {
      today: MONDAY,
      bank: {
        transactions: [
          paid('Corner Shop', 1, '2027-01-31'),
          paid('Corner Shop', 100, '2027-02-01'),
          paid('Corner Shop', 50, '2027-02-07'),
          paid('Box Delivery', 300, '2027-02-03'),
          paid('Burger Bar', 200, '2027-02-05'),
          paid('Bus', 999, '2027-02-05'),
          paid('Corner Shop', 999, '2027-02-04', { state: 'pending' }),
          paid('Corner Shop', 999, '2027-02-04', { currency: 'EUR' }),
          paid('Corner Shop', 1, '2027-02-08'),
        ],
        readThrough: MONDAY,
        lost: [],
      },
      firstDay: EARLY,
      rules,
      weeklyBudget: 1000_00,
      ...fields,
    });

  it('is what was booked for food from Monday to Sunday', () => {
    expect(figures()).toEqual({
      week: WEEK,
      coverage: { running: false, startsOn: null, complete: true },
      food: 650_00,
      inShops: 150_00,
      delivered: 300_00,
      takeaway: 200_00,
      trips: 2,
      leftOfBudget: 350_00,
    });
  });

  it('leaves nothing of a budget that is not set, or in a week the ledger has in part', () => {
    expect(figures({ weeklyBudget: null }).leftOfBudget).toBeNull();
    expect(figures({ firstDay: day('2027-02-02') }).leftOfBudget).toBeNull();
  });
});

describe('the weeks', () => {
  it('run from this one back to the one the ledger starts in', () => {
    expect(weeksSince(day('2027-01-31'), day('2027-02-10'))).toEqual([
      { from: '2027-02-08', to: '2027-02-14' },
      { from: '2027-02-01', to: '2027-02-07' },
      { from: '2027-01-25', to: '2027-01-31' },
    ]);
  });
});

describe('how much of a period the ledger holds', () => {
  const coverage = (
    today: string,
    readThrough: string | null,
    { lost = [] as readonly string[], firstDay = '2027-01-01' } = {},
  ) =>
    coverageOf(
      WEEK,
      day(today),
      { readThrough: readThrough === null ? null : day(readThrough), lost: lost.map(day) },
      day(firstDay),
    );

  it.each([
    ['read the day after it ended', '2027-02-09', '2027-02-08', {}, true],
    // More can be booked on the day of a read.
    ['read on its last day only', '2027-02-09', '2027-02-07', {}, false],
    ['running and read today', '2027-02-04', '2027-02-04', {}, true],
    ['running and read yesterday', '2027-02-04', '2027-02-03', {}, false],
    ['never read', '2027-02-09', null, {}, false],
    ['an account lost in it', '2027-02-09', '2027-02-09', { lost: ['2027-02-07'] }, false],
    ['an account lost before it', '2027-02-09', '2027-02-09', { lost: ['2027-01-31'] }, true],
    ['an account lost after it', '2027-02-09', '2027-02-09', { lost: ['2027-02-08'] }, true],
    ['begun before the ledger', '2027-02-09', '2027-02-09', { firstDay: '2027-02-03' }, true],
  ] as const)('%s', (_, today, readThrough, fields, complete) => {
    expect(coverage(today, readThrough, fields)).toEqual({
      running: today <= WEEK.to,
      startsOn: 'firstDay' in fields ? fields.firstDay : null,
      complete,
    });
  });
});
