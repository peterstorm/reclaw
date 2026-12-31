// ─── One month in figures (functional core) ───────────────────────────────────
//
// What came in, what went out per category, and how much of it the ledger holds. The monthly message
// and the spending notes both read these, so they cannot tell the user two different sums.

import { ownTransfers, spendingByPayee } from './bank.js';
import type { IsoDate } from './iso-date.js';
import type { CategoryRules } from './spending-categories.js';
import {
  CURRENCY,
  type CategorySpending,
  type LedgerView,
  type Month,
  covers,
  dayAfter,
  daysIn,
  firstDayOf,
  firstLost,
  foreignLine,
  lostLine,
  monthBefore,
  spendingByCategory,
  spentOn,
  total,
  within,
  withoutSavings,
} from './spending.js';

/** A trip for a few things is the kind that can be planned away. */
export const SMALL_PURCHASE = 100_00;

export type MonthFigures = {
  readonly month: Month;
  /** Payments in kroner, in and out. The sums below are of these. */
  readonly payments: number;
  /** Payments in another currency, which are in no sum. */
  readonly foreign: number;
  readonly income: number;
  readonly saved: number;
  readonly spent: readonly CategorySpending[];
  /** Null: the ledger does not have both months from their first day to their last. */
  readonly spentBefore: readonly CategorySpending[] | null;
  readonly smallGroceryPurchases: number;
  /** Null: the ledger has the month from its first day. */
  readonly startsOn: IsoDate | null;
  /** Every account was read after the month ended. */
  readonly finished: boolean;
  /** The days the ledger holds. Null: no day was read in every account, so there is no rate. */
  readonly days: number | null;
  /** When an account was read for the last time, in this month or the one before. */
  readonly lostOn: IsoDate | null;
};

/** How much of the month, and of the one before it, the ledger holds. */
const monthCoverage = (month: Month, last: Month, ledger: LedgerView, firstDay: IsoDate) => {
  const { readThrough } = ledger;
  const from = firstDay > month.from ? firstDay : month.from;
  // More can be booked on the day of a read, so a month is finished once a later day was read.
  const readBy = dayAfter(month.to);
  const finished = readThrough !== null && readThrough >= readBy;
  const to = finished || readThrough === null ? month.to : readThrough;
  return {
    startsOn: from > month.from ? from : null,
    finished,
    days: to < from ? null : daysIn(from, to),
    // Its payments are in one of the two months and not in the other, or in half of one.
    lostOn: firstLost(ledger.lost, last.from, month.to) ?? null,
    comparable: covers({ from: last.from, to: month.to, readBy }, ledger, firstDay),
  };
};

/** What the sums of the month lack, in the words the message and the note share. */
export const gapSentences = ({
  finished,
  lostOn,
  foreign,
}: Pick<MonthFigures, 'finished' | 'lostOn' | 'foreign'>): readonly string[] => [
  ...(finished ? [] : ['Not complete: an account has not been read since the month ended.']),
  ...(lostOn === null ? [] : [lostLine(lostOn)]),
  ...foreignLine(foreign),
];

/** The figures of a month: the one a payment was booked in, up to four days after a card purchase. */
export const monthFigures = (
  month: Month,
  ledger: LedgerView,
  rules: CategoryRules,
): MonthFigures => {
  // A pending row is not spent yet, and the next read replaces it.
  const booked = ledger.transactions.filter((t) => t.state === 'booked');
  const inKroner = booked.filter((t) => t.currency === CURRENCY);
  const inMonth = within(inKroner, month);
  const last = monthBefore(month.from);
  const { comparable, ...coverage } = monthCoverage(
    month,
    last,
    ledger,
    firstDayOf(booked) ?? month.to,
  );
  const all = spendingByCategory(spendingByPayee(inMonth), rules);
  const spent = withoutSavings(all);
  const own = ownTransfers(inMonth);
  // Sorted out as all spending is. Both ends of an own transfer are as small, so it stays a pair.
  const small = spendingByCategory(
    spendingByPayee(inMonth.filter((t) => Math.abs(t.hundredths) < SMALL_PURCHASE)),
    rules,
  ).find(({ category }) => category === 'groceries');
  return {
    month,
    payments: inMonth.length,
    foreign: within(booked, month).length - inMonth.length,
    income: total(inMonth.filter((t) => t.hundredths > 0 && !own.has(t))),
    saved: total(all) - total(spent),
    spent,
    spentBefore: comparable ? spentOn(within(inKroner, last), rules) : null,
    smallGroceryPurchases: small?.count ?? 0,
    ...coverage,
  };
};
