// ─── Shown Reviews ────────────────────────────────────────────────────────────
//
// The Fugue reviews reclaw shows, in one Redis hash by the token of their buttons.
// An entry is removed when its run has ended, so the hash needs no expiry.

import {
  type ShownReview,
  type ShownReviews,
  parseShownReview,
  serializeShownReview,
} from '../core/fugue-review.js';
import { parseJson } from './http-fetch.js';

export const SHOWN_REVIEWS_KEY = 'reclaw:fugue-reviews';

/** The calls it needs of ioredis. */
export type ReviewRedisClient = {
  hgetall(key: string): Promise<Record<string, string>>;
  hget(key: string, field: string): Promise<string | null>;
  hset(key: string, field: string, value: string): Promise<number>;
  hdel(key: string, field: string): Promise<number>;
};

export function createShownReviews(redis: ReviewRedisClient): ShownReviews {
  /** An entry this version cannot read is dropped: a review that still waits is then shown again. */
  const readable = async ([field, raw]: [string, string]): Promise<ShownReview[]> => {
    const review = parseShownReview(parseJson(raw));
    if (review !== null) return [review];
    console.warn(`[fugue-reviews] Dropping a stored review that cannot be read: ${field}`);
    await redis.hdel(SHOWN_REVIEWS_KEY, field);
    return [];
  };

  return {
    all: async () => {
      const entries = Object.entries(await redis.hgetall(SHOWN_REVIEWS_KEY));
      return (await Promise.all(entries.map(readable))).flat();
    },
    find: async (token) => {
      const raw = await redis.hget(SHOWN_REVIEWS_KEY, token);
      return raw === null ? null : parseShownReview(parseJson(raw));
    },
    save: async (review) => {
      await redis.hset(SHOWN_REVIEWS_KEY, review.token, serializeShownReview(review));
    },
    remove: async (token) => {
      await redis.hdel(SHOWN_REVIEWS_KEY, token);
    },
  };
}
