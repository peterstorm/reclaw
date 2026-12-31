// ─── The food of one week in figures (functional core) ────────────────────────
//
// A week runs from Monday to Sunday. What was bought for the food budget, and what that leaves of it.

import type { LedgerTransaction } from './bank.js';
import { addDays } from './household-supply.js';
import type { IsoDate } from './iso-date.js';
import { type Category, type CategoryRules, FOOD } from './spending-categories.js';
import {
  CURRENCY,
  type Coverage,
  type LedgerView,
  type Period,
  coverageOf,
  inCategories,
  spentOn,
  total,
  within,
} from './spending.js';

export type WeekFigures = {
  readonly week: Period;
  readonly coverage: Coverage;
  readonly food: number;
  readonly inShops: number;
  readonly delivered: number;
  readonly takeaway: number;
  /** Payments in shops. */
  readonly trips: number;
  /** Null: there is no budget, or days are missing, which would look like money that was not spent. */
  readonly leftOfBudget: number | null;
};

const mondayOf = (day: IsoDate): IsoDate =>
  addDays(day, -((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7));

/** Newest first, from this week back to the one the ledger starts in. */
export const weeksSince = (firstDay: IsoDate, today: IsoDate): readonly Period[] => {
  const weeks: Period[] = [];
  for (let from = mondayOf(today); addDays(from, 6) >= firstDay; from = addDays(from, -7))
    weeks.push({ from, to: addDays(from, 6) });
  return weeks;
};

export const weekFigures = (
  week: Period,
  {
    today,
    bank,
    firstDay,
    rules,
    weeklyBudget,
  }: {
    readonly today: IsoDate;
    readonly bank: LedgerView;
    readonly firstDay: IsoDate;
    readonly rules: CategoryRules;
    readonly weeklyBudget: number | null;
  },
): WeekFigures => {
  const isSpent = ({ state, currency }: LedgerTransaction) =>
    state === 'booked' && currency === CURRENCY;
  const spent = spentOn(within(bank.transactions, week).filter(isSpent), rules);
  const inCategory = (category: Category) => inCategories(spent, new Set([category]));
  const food = total(inCategories(spent, FOOD));
  const coverage = coverageOf(week, today, bank, firstDay);
  const whole = coverage.startsOn === null && coverage.complete;
  return {
    week,
    coverage,
    food,
    inShops: total(inCategory('groceries')),
    delivered: total(inCategory('delivered')),
    takeaway: total(inCategory('eating-out')),
    trips: inCategory('groceries').reduce((sum, { count }) => sum + count, 0),
    leftOfBudget: weeklyBudget === null || !whole ? null : weeklyBudget - food,
  };
};
