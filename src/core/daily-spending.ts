// ─── The daily spending message (functional core) ────────────────────────────
//
// What the ledger first stored in the 24 hours up to the message, what is left of the week's goals,
// and what the month has come to.

import {
  BANK_TIME_ZONE,
  type DatedBalances,
  type StoredTransaction,
  ownTransfers,
} from './bank.js';
import { localDate } from './clock.js';
import {
  type WatchlistError,
  type WeeklyGoals,
  describeWatchlistError,
} from './grocery-watchlist.js';
import { addDays } from './household-supply.js';
import type { IsoDate } from './iso-date.js';
import { BILLS, type CategoryRules, FOOD } from './spending-categories.js';
import {
  CURRENCY,
  type CategorySpending,
  type LedgerView,
  type Month,
  behindLines,
  coverageMarks,
  covers,
  firstDayOf,
  firstLost,
  foreignLine,
  inCategories,
  kroner,
  lostLine,
  monthBefore,
  monthOf,
  plural,
  shortDay,
  spentOn,
  standingOf,
  total,
  unsortedLines,
  within,
} from './spending.js';
import type { Result } from './types.js';
import { goalLines, isWhole, weekFigures, weekOf } from './week-figures.js';

/** The hour in `workspace/skills/daily-spending.yaml`: what is read later is the next day's news. */
export const DAILY_HOUR = 7;
/** A purchase is booked the day after it at the earliest, and read the morning after that. */
const DAYS_TO_THE_NEWS = 2;
const LISTED = 10;
const MS_PER_HOUR = 3_600_000;

export type DailyView = Omit<LedgerView, 'transactions'> & {
  /** All the ledger holds. */
  readonly transactions: readonly StoredTransaction[];
  /** The newest balances of each account. */
  readonly balances: readonly DatedBalances[];
  readonly goals: Result<WeeklyGoals, WatchlistError>;
};

export type DailyMessage =
  | { readonly kind: 'news'; readonly text: string }
  /** Nothing the user spent is news. `behind` says when that may only be because of a missing read. */
  | { readonly kind: 'quiet'; readonly behind: readonly string[] };

/** The day whose message tells about a row: a read at noon is news the next morning. */
export const messageDay = (seen: Date): IsoDate =>
  localDate(new Date(seen.getTime() + (24 - DAILY_HOUR) * MS_PER_HOUR), BANK_TIME_ZONE);

// ─── News ─────────────────────────────────────────────────────────────────────

type BookedTransaction = StoredTransaction & { readonly state: 'booked' };

const isBooked = (t: StoredTransaction): t is BookedTransaction => t.state === 'booked';

/** When an account was first read, and the oldest day that read gave. */
type FirstRead = { readonly at: Date; readonly from: string };

const firstReads = (booked: readonly BookedTransaction[]): ReadonlyMap<string, FirstRead> => {
  const reads = new Map<string, FirstRead>();
  for (const { accountId, firstSeenAt: at, date } of booked) {
    const first = reads.get(accountId);
    const age = first === undefined ? -1 : at.getTime() - first.at.getTime();
    if (first === undefined || age < 0 || (age === 0 && date < first.from))
      reads.set(accountId, { at, from: date });
  }
  return reads;
};

/**
 * Money out that belongs to this day's message. What an account's first read gave is its history, and
 * so is an older row that a later read of the full history adds.
 */
const newlyBooked = (
  booked: readonly BookedTransaction[],
  day: IsoDate,
): readonly BookedTransaction[] => {
  const reads = firstReads(booked);
  const isHistory = ({ accountId, firstSeenAt, date }: BookedTransaction): boolean => {
    const first = reads.get(accountId);
    return first === undefined || firstSeenAt <= first.at || date < first.from;
  };
  // Paired over all rows: the two ends of an own transfer may be read on different days.
  const own = ownTransfers(booked);
  return booked.filter(
    (t) => t.hundredths < 0 && !own.has(t) && messageDay(t.firstSeenAt) === day && !isHistory(t),
  );
};

// ─── Sums ─────────────────────────────────────────────────────────────────────

type Spent = readonly CategorySpending[];

/** An older balance may have reserved what is booked by now, so only those of the day count. */
const reserved = (accounts: DailyView['balances'], day: IsoDate): number =>
  accounts
    .filter(({ date }) => date === day)
    .reduce((sum, { balances }) => sum + (standingOf(balances)?.reserved ?? 0), 0);

// ─── Lines ────────────────────────────────────────────────────────────────────

const payeeLines = (spent: Spent): readonly string[] => {
  const payees = spent.flatMap((group) => group.payees).sort((a, b) => b.hundredths - a.hundredths);
  const rest = payees.slice(LISTED);
  return [
    ...payees
      .slice(0, LISTED)
      .map((l) => `• ${l.payee}: ${kroner(l.hundredths)}${l.count > 1 ? ` (${l.count}×)` : ''}`),
    ...(rest.length === 0 ? [] : [`• ${rest.length} more: ${kroner(total(rest))}`]),
  ];
};

const comparison = (now: number, before: number): string => {
  const difference = Math.round((now - before) / 100);
  if (difference === 0) return ', as much as at this point last month';
  const size = kroner(Math.abs(difference) * 100);
  return `, ${size} ${difference > 0 ? 'more' : 'less'} than at this point last month`;
};

/**
 * Food up to yesterday against the same days of the month before: today's purchases are booked after
 * the message. Empty when the ledger does not cover all of those days.
 */
const foodChange = (
  day: IsoDate,
  view: DailyView,
  booked: readonly BookedTransaction[],
  rules: CategoryRules,
): string => {
  const last = monthBefore(day);
  const yesterday = Number(day.slice(8)) - 1;
  const covered = covers({ from: last.from, to: day, readBy: day }, view, firstDayOf(booked));
  if (yesterday === 0 || !covered) return '';
  const upToYesterday = (month: Month): number => {
    const days = within(booked, month).filter((t) => Number(t.date.slice(8)) <= yesterday);
    const inKroner = days.filter((t) => t.currency === CURRENCY);
    return total(inCategories(spentOn(inKroner, rules), FOOD));
  };
  return comparison(upToYesterday(monthOf(day)), upToYesterday(last));
};

const monthLines = (
  day: IsoDate,
  view: DailyView,
  booked: readonly BookedTransaction[],
  rules: CategoryRules,
): readonly string[] => {
  const inKroner = within(booked, monthOf(day)).filter((t) => t.currency === CURRENCY);
  const spent = spentOn(inKroner, rules);
  if (spent.length === 0) return [];
  const bills = total(inCategories(spent, BILLS));
  const food = inCategories(spent, FOOD);
  const trips = food.find(({ category }) => category === 'groceries')?.count ?? 0;
  return [
    '',
    `This month: ${kroner(total(spent))}${bills > 0 ? `, of which bills ${kroner(bills)}` : ''}`,
    ...(food.length === 0
      ? []
      : [`🍽️ Food: ${kroner(total(food))}${foodChange(day, view, booked, rules)}`]),
    ...(trips === 0 ? [] : [`🛒 ${plural(trips, 'grocery purchase', 'grocery purchases')}`]),
  ];
};

/**
 * What is left of the goals while the week can still be changed, or how it ended. It is the week of the
 * newest purchases the bank can have told of, so Tuesday's message closes the week before.
 */
const weekLines = (
  day: IsoDate,
  { goals, ...bank }: DailyView,
  booked: readonly BookedTransaction[],
  rules: CategoryRules,
): readonly string[] => {
  if (!goals.ok) return ['', `🎯 No weekly goals: ${describeWatchlistError(goals.error)}`];
  const { weeklyBudget, weeklyPurchases } = goals.value;
  const firstDay = firstDayOf(booked);
  if (firstDay === undefined || (weeklyBudget === null && weeklyPurchases === null)) return [];
  const week = weekOf(addDays(day, -DAYS_TO_THE_NEWS));
  const figures = weekFigures(week, { today: day, bank, firstDay, rules, weeklyBudget });
  const heading = [
    `🎯 Food bought ${shortDay(week.from)} to ${shortDay(week.to)}`,
    ...coverageMarks(figures.coverage),
  ].join(', ');
  const left = isWhole(figures.coverage) ? goalLines(figures, goals.value) : [];
  return ['', `${heading}: ${kroner(figures.food)}`, ...left.map((line) => `• ${line}`)];
};

/** Why the month may hold more than the message says. */
const gapLines = (
  day: IsoDate,
  { readThrough, lost }: DailyView,
  booked: readonly BookedTransaction[],
): readonly string[] => {
  const { from } = monthOf(day);
  const firstDay = firstDayOf(booked);
  const lostOn = firstLost(lost, from, day);
  return [
    ...(firstDay !== undefined && firstDay > from
      ? [`Counted from ${shortDay(firstDay)}, where the ledger starts.`]
      : []),
    ...behindLines(day, readThrough),
    ...(lostOn === undefined ? [] : [lostLine(lostOn)]),
  ];
};

/** The message of one day. A day whose message was never sent is not made up for by the next one. */
export const dailySpending = (
  day: IsoDate,
  view: DailyView,
  rules: CategoryRules,
): DailyMessage => {
  const booked = view.transactions.filter(isBooked);
  const news = spentOn(newlyBooked(booked, day), rules);
  if (news.length === 0) return { kind: 'quiet', behind: behindLines(day, view.readThrough) };
  const inKroner = news.filter((group) => group.currency === CURRENCY);
  const foreign = news.filter((group) => group.currency !== CURRENCY);
  const held = reserved(view.balances, day);
  const text = [
    `🧾 Newly booked${inKroner.length === 0 ? '' : `: ${kroner(total(inKroner))}`}`,
    ...payeeLines(inKroner),
    ...foreignLine(foreign.reduce((sum, group) => sum + group.count, 0)),
    ...weekLines(day, view, booked, rules),
    ...monthLines(day, view, booked, rules),
    ...(held === 0 ? [] : [`💳 Reserved on the card, not booked yet: ${kroner(held)}`]),
    ...gapLines(day, view, booked),
    ...unsortedLines(inKroner),
  ].join('\n');
  return { kind: 'news', text };
};
