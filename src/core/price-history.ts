// The shop prices of earlier days, in the domain's terms. Adapter: src/infra/price-history.ts.

import type { IsoDate } from './iso-date.js';
import type { ShopPrice } from './shop-prices.js';

/** All prices read on one day. The price service shows a week back at most, so they are kept here. */
export type PriceDay = { readonly day: IsoDate; readonly prices: readonly ShopPrice[] };

export type PriceHistory = {
  /** Keep a day's prices, in place of what was kept of that day. */
  readonly save: (day: PriceDay) => void;
  /** The last day before this one that was kept. Null: there is none. */
  readonly lastBefore: (day: IsoDate) => PriceDay | null;
  readonly close: () => void;
};
