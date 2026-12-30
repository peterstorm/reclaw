// ─── The daily spending message (functional core) ────────────────────────────
//
// What was booked since the last message, and what the month has come to. Null on a day without news.

import {
  BANK_TIME_ZONE,
  type Balance,
  type LedgerTransaction,
  type StoredTransaction,
  ownTransfers,
  spendingByPayee,
} from './bank.js';
import { localDate } from './clock.js';
import type { IsoDate } from './iso-date.js';
import { BILLS, type Category, type CategoryRules, FOOD } from './spending-categories.js';
import {
  CURRENCY,
  type LedgerView,
  type Month,
  firstLost,
  foreignLine,
  kroner,
  lostLine,
  monthBefore,
  monthOf,
  plural,
  shortDay,
  spendingByCategory,
  total,
  unsortedLines,
  within,
} from './spending-summary.js';

/** The hour in `workspace/skills/daily-spending.yaml`: what is read later is the next day's news. */
export const DAILY_HOUR = 7;
const LISTED = 10;
const MS_PER_HOUR = 3_600_000;

export type DailyView = Omit<LedgerView, 'transactions'> & {
  /** All the ledger holds up to the day of the message. */
  readonly transactions: readonly StoredTransaction[];
  /** The balances read on the day of the message, per account. */
  readonly balances: readonly (readonly Balance[])[];
};

/** The day whose message tells about a row: a read at noon is news the next morning. */
export const messageDay = (seen: Date): IsoDate =>
  localDate(new Date(seen.getTime() + (24 - DAILY_HOUR) * MS_PER_HOUR), BANK_TIME_ZONE);

/**
 * Money out that this day's message is the first to know. All an account holds is new on the day it
 * is first read, so those rows are its history and not news.
 */
const newlyBooked = (
  booked: readonly StoredTransaction[],
  day: IsoDate,
): readonly StoredTransaction[] => {
  const firstRead = new Map<string, Date>();
  for (const { accountId, firstSeenAt } of booked) {
    const first = firstRead.get(accountId);
    if (first === undefined || firstSeenAt < first) firstRead.set(accountId, firstSeenAt);
  }
  const newHere = new Set(
    [...firstRead].flatMap(([accountId, first]) => (messageDay(first) === day ? [accountId] : [])),
  );
  // Paired over all rows: the two ends of an own transfer may be read on different days.
  const own = ownTransfers(booked);
  return booked.filter(
    (t) =>
      t.hundredths < 0 &&
      !own.has(t) &&
      !newHere.has(t.accountId) &&
      messageDay(t.firstSeenAt) === day,
  );
};

/** Money put aside left the account and is still the user's. */
const spentOn = (transactions: readonly LedgerTransaction[], rules: CategoryRules) =>
  spendingByCategory(spendingByPayee(transactions), rules).filter(
    ({ category }) => category !== 'savings',
  );

type Spent = ReturnType<typeof spentOn>;

const inCategories = (spent: Spent, categories: ReadonlySet<Category>): Spent =>
  spent.filter(({ category }) => category !== null && categories.has(category));

/**
 * Jyske names no card purchase before it is booked, only two balances: the booked one, and what is
 * left of it after the purchases it has reserved money for.
 */
const reserved = (balances: DailyView['balances']): number =>
  total(
    balances.map((account) => {
      const inKroner = (type: string) =>
        account.find((b) => b.type === type && b.currency === CURRENCY)?.hundredths;
      const booked = inKroner('ITAV');
      const left = inKroner('FWAV');
      const held = booked === undefined || left === undefined ? 0 : booked - left;
      return { hundredths: Math.max(0, held) };
    }),
  );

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
 * the message. Empty when the ledger does not have all of those days.
 */
const foodChange = (
  day: IsoDate,
  booked: readonly LedgerTransaction[],
  lost: LedgerView['lost'],
  rules: CategoryRules,
): string => {
  const last = monthBefore(day);
  const yesterday = Number(day.slice(8)) - 1;
  const covered = booked.some((t) => t.date <= last.from) && !firstLost(lost, last.from, day);
  if (yesterday === 0 || !covered) return '';
  const upToYesterday = (month: Month) =>
    total(
      inCategories(
        spentOn(
          within(booked, month).filter((t) => Number(t.date.slice(8)) <= yesterday),
          rules,
        ),
        FOOD,
      ),
    );
  return comparison(upToYesterday(monthOf(day)), upToYesterday(last));
};

const monthLines = (
  day: IsoDate,
  booked: readonly LedgerTransaction[],
  lost: LedgerView['lost'],
  rules: CategoryRules,
): readonly string[] => {
  const spent = spentOn(within(booked, monthOf(day)), rules);
  if (spent.length === 0) return [];
  const bills = total(inCategories(spent, BILLS));
  const food = inCategories(spent, FOOD);
  const trips = food.find(({ category }) => category === 'groceries')?.count ?? 0;
  return [
    '',
    `This month: ${kroner(total(spent))}${bills > 0 ? `, of which bills ${kroner(bills)}` : ''}`,
    ...(food.length === 0
      ? []
      : [
          `🍽️ Food: ${kroner(total(food))}${foodChange(day, booked, lost, rules)}`,
          ...(trips === 0 ? [] : [`🛒 ${plural(trips, 'grocery purchase', 'grocery purchases')}`]),
        ]),
  ];
};

/** Why the month may hold more than the message says. */
const gapLines = (
  day: IsoDate,
  { readThrough, lost }: DailyView,
  booked: readonly LedgerTransaction[],
): readonly string[] => {
  const { from } = monthOf(day);
  const firstDay = booked.map((t) => t.date).sort()[0];
  const lostOn = firstLost(lost, from, day);
  return [
    ...(firstDay !== undefined && firstDay > from
      ? [`Counted from ${shortDay(firstDay)}, where the ledger starts.`]
      : []),
    ...(readThrough === null || readThrough < day
      ? [
          `Not up to date: an account ${readThrough === null ? 'was never read' : `was last read on ${shortDay(readThrough)}`}.`,
        ]
      : []),
    ...(lostOn === undefined ? [] : [lostLine(lostOn)]),
  ];
};

/** The message of one day, or null when nothing the user spent was booked since the last one. */
export const dailySpending = (
  day: IsoDate,
  view: DailyView,
  rules: CategoryRules,
): string | null => {
  const booked = view.transactions.filter((t) => t.state === 'booked');
  const news = spentOn(newlyBooked(booked, day), rules);
  if (news.length === 0) return null;
  const inKroner = news.filter((group) => group.currency === CURRENCY);
  const foreign = news.filter((group) => group.currency !== CURRENCY);
  const held = reserved(view.balances);
  return [
    `🧾 Newly booked: ${kroner(total(inKroner))}`,
    ...payeeLines(inKroner),
    ...foreignLine(foreign.reduce((sum, group) => sum + group.count, 0)),
    ...monthLines(
      day,
      booked.filter((t) => t.currency === CURRENCY),
      view.lost,
      rules,
    ),
    ...(held === 0 ? [] : [`💳 Reserved on the card, not booked yet: ${kroner(held)}`]),
    ...gapLines(day, view, booked),
    ...unsortedLines(inKroner),
  ].join('\n');
};
