// ─── Shop prices (functional core) ────────────────────────────────────────────
//
// What a product costs today in the shops, as a price service lists it.

import { match } from 'ts-pattern';
import type { IsoDate } from './iso-date.js';
import type { Result } from './types.js';

/**
 * The shops whose prices are read, by the price service's own name for them, and how the user writes
 * them. Border shops and home delivery from a corner shop are left out: they are no weekly shopping.
 */
export const SHOPS = {
  '365discount': '365discount',
  bilka: 'Bilka',
  bilkatogo: 'BilkaToGo',
  brugsen: 'Brugsen',
  fotex: 'Føtex',
  kvickly: 'Kvickly',
  letkob: 'LetKøb',
  lidl: 'Lidl',
  lovbjerg: 'Løvbjerg',
  meny: 'Meny',
  minkobmand: 'Min Købmand',
  nemlig: 'nemlig.com',
  netto: 'Netto',
  rema1000: 'Rema 1000',
  spar: 'Spar',
  superbrugsen: 'SuperBrugsen',
} as const;
export type Shop = keyof typeof SHOPS;
export const ALL_SHOPS = Object.keys(SHOPS) as readonly Shop[];

export type ShopPrice = {
  readonly productId: number;
  readonly shop: Shop;
  /** One piece. */
  readonly hundredths: number;
  /** `quantity` pieces for `hundredths` together. */
  readonly multiBuy: { readonly quantity: number; readonly hundredths: number } | null;
  /** Null: the shop's normal price. Both days are included; null is a day the shop does not say. */
  readonly offer: { readonly from: IsoDate | null; readonly to: IsoDate | null } | null;
};

export type FoundProduct = {
  readonly id: number;
  readonly name: string;
  readonly size: string;
  readonly shops: readonly string[];
};

/** Asks a price service. One call is one request of a small weekly allowance. */
export type PriceService = {
  /** Today's prices of these products. One that the service does not know is left out. */
  readonly prices: (ids: readonly number[]) => Promise<Result<readonly ShopPrice[], PriceError>>;
  /** Products by name, or by the number under the barcode. */
  readonly find: (text: string) => Promise<Result<readonly FoundProduct[], PriceError>>;
};

export type PriceError =
  | { readonly kind: 'no-key' }
  /** The week's requests are used up. */
  | { readonly kind: 'spent' }
  | { readonly kind: 'refused'; readonly status: number }
  | { readonly kind: 'unreachable'; readonly message: string }
  | { readonly kind: 'unreadable'; readonly issues: readonly string[] };

export const describePriceError = (error: PriceError): string =>
  match(error)
    .with({ kind: 'no-key' }, () => 'there is no key for Prej')
    .with({ kind: 'spent' }, () => "this week's free lookups at Prej are used up")
    .with({ kind: 'refused' }, ({ status }) => `Prej answered HTTP ${status}`)
    .with({ kind: 'unreachable' }, ({ message }) => `Prej could not be reached: ${message}`)
    .with(
      { kind: 'unreadable' },
      ({ issues }) => `Prej's prices were not in the expected format: ${issues.join('; ')}`,
    )
    .exhaustive();

export const holdsOn = ({ offer }: ShopPrice, day: IsoDate): boolean =>
  (offer?.from ?? day) <= day && (offer?.to ?? day) >= day;

/** What one piece costs at best, which may take buying several. */
export const priceEach = ({ hundredths, multiBuy }: ShopPrice): number =>
  multiBuy === null
    ? hundredths
    : Math.min(hundredths, Math.round(multiBuy.hundredths / multiBuy.quantity));

/** What so many pieces cost, with the multi-buy as often as it fits. */
export const costOf = ({ hundredths, multiBuy }: ShopPrice, pieces: number): number => {
  if (multiBuy === null) return pieces * hundredths;
  const deals = Math.floor(pieces / multiBuy.quantity);
  const withDeals = deals * multiBuy.hundredths + (pieces % multiBuy.quantity) * hundredths;
  return Math.min(withDeals, pieces * hundredths);
};

/** `14.50 kr`: whole kroner would hide half of what a yoghurt is cheaper. */
export const exactKroner = (hundredths: number): string => `${(hundredths / 100).toFixed(2)} kr`;

export const median = (values: readonly number[]): number | null => {
  const sorted = [...values].sort((a, b) => a - b);
  const upper = sorted[Math.floor(sorted.length / 2)];
  const lower = sorted[Math.ceil(sorted.length / 2) - 1];
  return upper === undefined || lower === undefined ? null : Math.round((lower + upper) / 2);
};
