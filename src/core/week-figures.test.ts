import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { LedgerTransaction } from './bank.js';
import { addDays } from './household-supply.js';
import { isoDateSchema } from './iso-date.js';
import { describeNoteError, parseCategoryNote } from './spending-categories.js';
import { coverageOf } from './spending.js';
import { goalLines, weekFigures, weekToldOn, weeksSince } from './week-figures.js';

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
const TUESDAY = day('2027-02-09');
const EARLY = day('2027-01-01');

describe('the food of a week', () => {
  const figures = (fields: Partial<Parameters<typeof weekFigures>[1]> = {}) =>
    weekFigures(WEEK, {
      today: TUESDAY,
      bank: {
        transactions: [
          // Bought on the weekend before.
          paid('Corner Shop', 1, '2027-02-01'),
          paid('Corner Shop', 100, '2027-02-02'),
          paid('Corner Shop', 50, '2027-02-08'),
          paid('Box Delivery', 300, '2027-02-03'),
          paid('Burger Bar', 200, '2027-02-05'),
          paid('Bus', 999, '2027-02-05'),
          paid('Corner Shop', 999, '2027-02-04', { state: 'pending' }),
          paid('Corner Shop', 999, '2027-02-04', { currency: 'EUR' }),
          paid('Corner Shop', 1, '2027-02-09'),
        ],
        readThrough: TUESDAY,
        lost: [],
      },
      firstDay: EARLY,
      rules,
      weeklyBudget: 1000_00,
      ...fields,
    });

  it('is what was booked for food from its Tuesday to the Monday after it', () => {
    expect(figures()).toEqual({
      week: WEEK,
      coverage: { running: false, startsOn: null, complete: true },
      food: 650_00,
      inShops: 150_00,
      delivered: 300_00,
      takeaway: 200_00,
      purchases: 2,
      leftOfBudget: 350_00,
    });
  });

  it('leaves nothing of a budget that is not set, or in a week the ledger has in part', () => {
    expect(figures({ weeklyBudget: null }).leftOfBudget).toBeNull();
    expect(figures({ firstDay: day('2027-02-03') }).leftOfBudget).toBeNull();
  });

  it('says from which day of purchase the ledger has it, never one after its end', () => {
    const startsOn = (firstDay: string) => figures({ firstDay: day(firstDay) }).coverage.startsOn;
    expect(startsOn('2027-02-02')).toBeNull();
    expect(startsOn('2027-02-03')).toBe('2027-02-02');
    expect(startsOn('2027-02-08')).toBe('2027-02-07');
  });

  it('is not over on the Monday after it, which has the weekend', () => {
    expect(figures({ today: MONDAY }).coverage.running).toBe(true);
  });

  it('has each purchase in the week it was made in, when it is booked on the next working day', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 400 }), (days) => {
        const bought = addDays(EARLY, days);
        const weekday = new Date(`${bought}T00:00:00Z`).getUTCDay();
        const booked = addDays(bought, weekday === 5 ? 3 : weekday === 6 ? 2 : 1);
        const today = addDays(booked, 1);
        const transactions = [paid('Corner Shop', 10, booked)];
        const bank = { transactions, readThrough: today, lost: [] };
        const having = weeksSince(EARLY, today).filter(
          (week) =>
            weekFigures(week, { today, bank, firstDay: EARLY, rules, weeklyBudget: null }).food > 0,
        );
        // Also the week that the message of the morning it is read tells of.
        expect(having).toEqual([weekToldOn(today)]);
        expect(having[0]?.from.localeCompare(bought)).toBeLessThanOrEqual(0);
        expect(having[0]?.to.localeCompare(bought)).toBeGreaterThanOrEqual(0);
      }),
    );
  });
});

describe('the goals of a week', () => {
  const made = { food: 650_00, purchases: 5, whole: true };
  it.each([
    [{ weeklyBudget: null, weeklyPurchases: null }, []],
    [{ weeklyBudget: 650_00, weeklyPurchases: null }, ['Budget 650 kr: 0 kr left']],
    [
      { weeklyBudget: 600_00, weeklyPurchases: 4 },
      ['Budget 600 kr: 50 kr over', 'Goal 4 purchases in shops: 5 made, 1 over'],
    ],
    [{ weeklyBudget: null, weeklyPurchases: 7 }, ['Goal 7 purchases in shops: 5 made, 2 left']],
  ])('say what is left or over: %j', (goals, lines) => {
    expect(goalLines(made, goals)).toEqual(lines);
    expect(goalLines({ ...made, whole: false }, goals)).toEqual([]);
  });
});

describe('the week a morning can tell of', () => {
  it.each([
    ['Monday', '2027-02-08', '2027-02-01'],
    ['Tuesday, which has the weekend', '2027-02-09', '2027-02-01'],
    ['Wednesday', '2027-02-10', '2027-02-08'],
    ['Sunday', '2027-02-14', '2027-02-08'],
  ])('on a %s', (_, morning, from) => {
    expect(weekToldOn(day(morning)).from).toBe(from);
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

  it('begin with one of which only the last day of booking is in the ledger', () => {
    expect(weeksSince(day('2027-02-01'), day('2027-02-01')).at(-1)?.from).toBe('2027-01-25');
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
