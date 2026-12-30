// The price alert and the weekly food message: the user's watchlist, the receipts, the bank and today's
// shop prices, brought together.

import { BANK_TIME_ZONE } from '../core/bank.js';
import { localDate } from '../core/clock.js';
import { foodWeek } from '../core/food-week.js';
import { goodPrices, newlyGood, priceAlert, pricesOf } from '../core/good-prices.js';
import type { GroceryLedger } from '../core/grocery-ports.js';
import {
  type FollowedProduct,
  type Watchlist,
  type WatchlistError,
  describeWatchlistError,
  priceIdsOf,
} from '../core/grocery-watchlist.js';
import { type Supply, supplies } from '../core/household-supply.js';
import type { PriceHistory } from '../core/price-history.js';
import type { ScriptOutcome } from '../core/script-skill.js';
import {
  type PriceError,
  type PriceService,
  type ShopPrice,
  describePriceError,
} from '../core/shop-prices.js';
import { describeNoteError } from '../core/spending-categories.js';
import { type Result, err, ok } from '../core/types.js';
import { LEDGER_START, type SummaryPorts, readState } from './bank-summary.js';

export type PricePorts = {
  readonly receipts: Pick<GroceryLedger, 'receipts'>;
  readonly readWatchlist: () => Promise<Result<Watchlist, WatchlistError>>;
  readonly service: Pick<PriceService, 'prices'>;
  readonly now: () => Date;
};

const message = (text: string): ScriptOutcome => ({ kind: 'message', text });

/**
 * The scheduled price check: tells which followed products became clearly cheaper since the last day that
 * was kept. A retry on the same day compares with the same day, so it says the same.
 */
export const runPriceAlert = async (
  ports: PricePorts & { readonly history: Pick<PriceHistory, 'save' | 'lastBefore'> },
): Promise<ScriptOutcome> => {
  const watchlist = await ports.readWatchlist();
  if (!watchlist.ok) return message(`🏷️ No price check: ${describeWatchlistError(watchlist.error)}`);
  const day = localDate(ports.now(), BANK_TIME_ZONE);
  const today = await ports.service.prices(priceIdsOf(watchlist.value));
  if (!today.ok) {
    const reason = describePriceError(today.error);
    // Thrown, so that the scheduler tries again: the others are the same in a minute.
    if (today.error.kind === 'unreachable') throw new Error(reason);
    return message(`🏷️ No price check: ${reason}`);
  }
  const bought = supplies(watchlist.value, ports.receipts.receipts(), day);
  const before = ports.history.lastBefore(day);
  const good = newlyGood(
    goodPrices(watchlist.value, bought, today.value, day),
    before === null ? [] : goodPrices(watchlist.value, bought, before.prices, before.day),
  );
  ports.history.save({ day, prices: today.value });
  const text = priceAlert(good);
  return text === null ? { kind: 'silent' } : message(text);
};

export type FoodWeekPorts = PricePorts & { readonly bank: Omit<SummaryPorts, 'now'> };

/** This week's message, or why there is none. Prices that could not be read are said in it. */
export const summariseFoodWeek = async ({
  receipts,
  readWatchlist,
  service,
  bank: { ledger, readRules },
  now,
}: FoodWeekPorts): Promise<Result<string, string>> => {
  const [watchlist, rules] = await Promise.all([readWatchlist(), readRules()]);
  if (!watchlist.ok) return err(describeWatchlistError(watchlist.error));
  if (!rules.ok) return err(describeNoteError(rules.error));
  const day = localDate(now(), BANK_TIME_ZONE);
  return ok(
    foodWeek(day, {
      bank: { transactions: ledger.transactions(LEDGER_START, day), ...readState(ledger) },
      rules: rules.value,
      watchlist: watchlist.value,
      receipts: receipts.receipts(),
      prices: await service.prices(priceIdsOf(watchlist.value)),
    }),
  );
};

/** The scheduled run. A note that does not parse is a message: only the user can mend it. */
export const runFoodWeek = async (ports: FoodWeekPorts): Promise<ScriptOutcome> => {
  const week = await summariseFoodWeek(ports);
  return message(week.ok ? week.value : `🍽️ No weekly food message: ${week.error}`);
};

export type ProductToday = {
  readonly product: FollowedProduct;
  /** Null: not bought in the last half year. */
  readonly supply: Supply | null;
  /** In the shops of the note, the cheapest first. */
  readonly prices: readonly ShopPrice[];
};

/** Every followed product with its prices today, for a question from chat. Nothing is kept. */
export const productsToday = async (
  { receipts, service, now }: Omit<PricePorts, 'readWatchlist'>,
  watchlist: Watchlist,
): Promise<Result<readonly ProductToday[], PriceError>> => {
  const day = localDate(now(), BANK_TIME_ZONE);
  const prices = await service.prices(priceIdsOf(watchlist));
  if (!prices.ok) return prices;
  const bought = supplies(watchlist, receipts.receipts(), day);
  return ok(
    watchlist.products.map((product) => ({
      product,
      supply: bought.find((supply) => supply.product === product) ?? null,
      prices: pricesOf(product, watchlist, prices.value, day),
    })),
  );
};
