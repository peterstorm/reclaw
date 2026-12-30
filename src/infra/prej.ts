// ─── Prej (price service adapter) ─────────────────────────────────────────────
//
// Danish shop prices from api.prej.app. The free plan has 200 requests a week for private use, so all
// followed products are asked for in one request.

import { z } from 'zod';
import { issuesOf } from '../core/bank.js';
import { errorMessage } from '../core/error-message.js';
import { isoDateSchema } from '../core/iso-date.js';
import {
  ALL_SHOPS,
  type FoundProduct,
  type PriceError,
  type PriceService,
  type Shop,
  type ShopPrice,
} from '../core/shop-prices.js';
import { type Result, err, ok } from '../core/types.js';
import { type HttpFetch, readJson } from './http-fetch.js';

const API = 'https://api.prej.app/v1';
const REQUEST_TIMEOUT_MS = 30_000;
const FOUND = 8;

/** Øre, as whole numbers. */
const oere = z.number().int().positive();

const priceSchema = z
  .object({
    chain_slug: z.string(),
    price: oere,
    is_offer: z.boolean(),
    offer_starts: isoDateSchema.nullable(),
    offer_ends: isoDateSchema.nullable(),
    multi_buy: z.object({ quantity: z.number().int().min(2), price: oere }).nullable(),
  })
  .transform((row) => ({
    chain: row.chain_slug,
    hundredths: row.price,
    multiBuy: row.multi_buy && {
      quantity: row.multi_buy.quantity,
      hundredths: row.multi_buy.price,
    },
    offer:
      row.is_offer || row.offer_starts !== null || row.offer_ends !== null
        ? { from: row.offer_starts, to: row.offer_ends }
        : null,
  }));

const batchSchema = z.object({
  products: z.array(z.object({ id: z.number().int(), prices: z.array(priceSchema) })),
});

const productSchema = z
  .object({
    id: z.number().int(),
    name: z.string(),
    quantity: z.number().nullish(),
    unit: z.string().nullish(),
    chains: z.array(z.string()).optional(),
    prices: z.array(z.object({ chain_slug: z.string() })).optional(),
  })
  .transform(
    ({ id, name, quantity, unit, chains, prices }): FoundProduct => ({
      id,
      name,
      size: [quantity, unit].filter((part) => part != null).join(' '),
      shops: chains ?? prices?.map(({ chain_slug }) => chain_slug) ?? [],
    }),
  );

const scanSchema = z.object({ product: productSchema }).transform(({ product }) => [product]);
const searchSchema = z
  .object({ results: z.array(z.object({ products: z.array(productSchema) })) })
  .transform(({ results }) => results.flatMap(({ products }) => products));

const isShop = (chain: string): chain is Shop => ALL_SHOPS.some((shop) => shop === chain);

const BARCODE = /^\d{8,14}$/;

/** A key that is missing is an answer, as only a request needs it. */
export const prejPrices = (fetch: HttpFetch, key: string | undefined): PriceService => {
  const ask = async <S extends z.ZodTypeAny>(
    path: string,
    schema: S,
    /** What a 404 means. */
    unknown?: z.output<S>,
  ): Promise<Result<z.output<S>, PriceError>> => {
    if (key === undefined || key === '') return err({ kind: 'no-key' });
    let response: Response;
    let body: unknown;
    try {
      response = await fetch(`${API}/${path}`, {
        headers: { Accept: 'application/json', Authorization: `Bearer ${key}` },
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      body = await readJson(response);
    } catch (thrown) {
      return err({ kind: 'unreachable', message: errorMessage(thrown) });
    }
    if (response.status === 404 && unknown !== undefined) return ok(unknown);
    if (response.status === 429) return err({ kind: 'spent' });
    if (response.status !== 200) return err({ kind: 'refused', status: response.status });
    const parsed = schema.safeParse(body);
    return parsed.success
      ? ok(parsed.data)
      : err({ kind: 'unreadable', issues: issuesOf(parsed.error) });
  };

  return {
    prices: async (ids) => {
      if (ids.length === 0) return ok([]);
      const answer = await ask(`products/batch?ids=${ids.join(',')}`, batchSchema);
      if (!answer.ok) return answer;
      return ok(
        answer.value.products.flatMap(({ id, prices }) =>
          prices.flatMap(({ chain, ...price }): readonly ShopPrice[] =>
            isShop(chain) ? [{ productId: id, shop: chain, ...price }] : [],
          ),
        ),
      );
    },
    find: (text) =>
      BARCODE.test(text)
        ? ask(`scan/${text}`, scanSchema, [])
        : ask(
            `products/search-batch?${new URLSearchParams({ q: text, limit: String(FOUND) })}`,
            searchSchema,
          ),
  };
};
