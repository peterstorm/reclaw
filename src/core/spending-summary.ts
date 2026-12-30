// ─── The month in numbers (functional core) ───────────────────────────────────
//
// What came in, what was spent on what, and how the food was bought, as one message. The month is
// the one a payment was booked in: a card purchase is booked up to four days after it was made.

import { type LedgerTransaction, ownTransfers, spendingByPayee } from './bank.js';
import {
  BILLS,
  CATEGORY_TITLES,
  type Category,
  type CategoryRules,
  FOOD,
} from './spending-categories.js';
import {
  CURRENCY,
  type CategorySpending,
  type LedgerView,
  type Month,
  categorised,
  covers,
  dayAfter,
  daysIn,
  firstDayOf,
  firstLost,
  foreignLine,
  kroner,
  lostLine,
  monthBefore,
  plural,
  shortDay,
  spendingByCategory,
  total,
  unsortedLines,
  within,
  withoutSavings,
} from './spending.js';

/** A trip for a few things is the kind that can be planned away. */
const SMALL_PURCHASE = 100_00;

const change = (now: number, before: number | undefined): string => {
  if (before === undefined) return '';
  const difference = Math.round((now - before) / 100);
  if (difference === 0) return ' (as last month)';
  return ` (${kroner(Math.abs(difference) * 100)} ${difference > 0 ? 'more' : 'less'})`;
};

const foodLines = (
  spent: readonly CategorySpending[],
  before: ReadonlyMap<Category | null, number> | null,
  small: number,
  /** Null: no day was read in every account, so there is no rate. */
  days: number | null,
): readonly string[] => {
  const food = categorised(spent).filter(({ category }) => FOOD.has(category));
  if (food.length === 0) return [];
  const previous =
    before === null ? undefined : [...FOOD].reduce((sum, c) => sum + (before.get(c) ?? 0), 0);
  const share = Math.round((100 * total(food)) / total(spent));
  const lines = food.map(({ category, hundredths, count, payees }) => {
    const head = `• ${CATEGORY_TITLES[category]}: ${kroner(hundredths)}`;
    if (category !== 'groceries') return `${head}, ${plural(count, 'purchase', 'purchases')}`;
    const rate = days === null ? '' : `, about ${Math.round((count / days) * 7)} a week`;
    const shops = [...payees]
      .sort((a, b) => b.count - a.count)
      .slice(0, 3)
      .map((shop) => `${shop.payee} ${shop.count}×`)
      .join(', ');
    return [
      `${head}, ${plural(count, 'purchase', 'purchases')}${rate}, ${kroner(hundredths / count)} each`,
      `   ${small} of them under ${kroner(SMALL_PURCHASE)}. Most often: ${shops}`,
    ].join('\n');
  });
  return [
    '',
    `🍽️ Food: ${kroner(total(food))}, ${share}% of what you spent${change(total(food), previous)}`,
    ...lines,
  ];
};

/** Bills that are new or have another amount than the month before. */
const billLines = (
  spent: readonly CategorySpending[],
  earlier: readonly CategorySpending[],
): readonly string[] => {
  const bills = (groups: readonly CategorySpending[]) =>
    categorised(groups).flatMap(({ category, payees }) => (BILLS.has(category) ? payees : []));
  const known = new Map(bills(earlier).map((l) => [l.payee.toLowerCase(), l.hundredths]));
  const changed = bills(spent).flatMap((line) => {
    const was = known.get(line.payee.toLowerCase());
    if (was === undefined)
      return [`• ${line.payee}: ${kroner(line.hundredths)}, not there last month`];
    return Math.abs(was - line.hundredths) < 100
      ? []
      : [`• ${line.payee}: ${kroner(was)} → ${kroner(line.hundredths)}`];
  });
  return changed.length === 0 ? [] : ['', 'Bills that changed', ...changed];
};

const monthName = (month: Month): string =>
  new Date(`${month.from}T00:00:00Z`).toLocaleDateString('en-GB', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });

/** How much of the month, and of the one before it, the ledger holds. */
const coverageOf = (
  month: Month,
  last: Month,
  ledger: LedgerView,
  booked: readonly LedgerTransaction[],
) => {
  const { readThrough } = ledger;
  const firstDay = firstDayOf(booked) ?? month.to;
  const from = firstDay > month.from ? firstDay : month.from;
  // More can be booked on the day of a read, so a month is finished once a later day was read.
  const readBy = dayAfter(month.to);
  const finished = readThrough !== null && readThrough >= readBy;
  const to = finished || readThrough === null ? month.to : readThrough;
  // Its payments are in one of the two months and not in the other, or in half of one.
  const lostOn = firstLost(ledger.lost, last.from, month.to);
  return {
    startsOn: from > month.from ? from : null,
    days: to < from ? null : daysIn(from, to),
    comparable: covers({ from: last.from, to: month.to, readBy }, ledger, firstDay),
    missing: [
      ...(finished ? [] : ['Not complete: an account has not been read since the month ended.']),
      ...(lostOn === undefined ? [] : [lostLine(lostOn)]),
    ],
  };
};

/**
 * The message about one month. It compares with the month before only when the ledger has both from
 * their first day to their last: half a month always looks cheaper.
 */
export const monthlySummary = (month: Month, ledger: LedgerView, rules: CategoryRules): string => {
  // A pending row is not spent yet, and the next read replaces it.
  const booked = ledger.transactions.filter((t) => t.state === 'booked');
  const inKroner = booked.filter((t) => t.currency === CURRENCY);
  const inMonth = within(inKroner, month);
  const foreign = within(booked, month).length - inMonth.length;
  const title = `📊 ${monthName(month)}`;
  const last = monthBefore(month.from);
  const { startsOn, days, comparable, missing } = coverageOf(month, last, ledger, booked);
  const gaps = [...missing, ...foreignLine(foreign)];
  if (inMonth.length === 0)
    return [title, 'The ledger has no payments in kroner in this month.', ...gaps].join('\n');

  const all = spendingByCategory(spendingByPayee(inMonth), rules);
  const earlier = comparable
    ? spendingByCategory(spendingByPayee(within(inKroner, last)), rules)
    : null;
  const before = earlier && new Map(earlier.map((g) => [g.category, g.hundredths]));
  const spent = withoutSavings(all);
  const saved = total(all) - total(spent);

  const own = ownTransfers(inMonth);
  const income = total(inMonth.filter((t) => t.hundredths > 0 && !own.has(t)));
  // Sorted out as all spending is. Both ends of an own transfer are as small, so it stays a pair.
  const small = spendingByCategory(
    spendingByPayee(inMonth.filter((t) => Math.abs(t.hundredths) < SMALL_PURCHASE)),
    rules,
  ).find(({ category }) => category === 'groceries');

  const others = categorised(spent).filter(({ category }) => !FOOD.has(category));
  return [
    title,
    `In ${kroner(income)} · spent ${kroner(total(spent))}${saved > 0 ? ` · put aside ${kroner(saved)}` : ''}`,
    ...(startsOn === null ? [] : [`Not a full month: the ledger starts on ${shortDay(startsOn)}.`]),
    ...gaps,
    ...foodLines(spent, before, small?.count ?? 0, days),
    ...(others.length === 0 ? [] : ['', 'The rest']),
    ...others.map(
      ({ category, hundredths }) =>
        `• ${CATEGORY_TITLES[category]}: ${kroner(hundredths)}${change(hundredths, before === null ? undefined : (before.get(category) ?? 0))}`,
    ),
    ...(earlier === null ? [] : billLines(spent, earlier)),
    ...unsortedLines(spent),
  ].join('\n');
};
