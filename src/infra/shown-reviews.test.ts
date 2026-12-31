import { describe, expect, it, vi } from 'vitest';
import { type ShownReview, reviewTokenFrom } from '../core/fugue-review.js';
import { type ReviewRedisClient, SHOWN_REVIEWS_KEY, createShownReviews } from './shown-reviews.js';

const hashes = () => {
  const fields = new Map<string, string>();
  const redis: ReviewRedisClient = {
    hgetall: async () => Object.fromEntries(fields),
    hget: async (_key, field) => fields.get(field) ?? null,
    hset: async (key, field, value) => {
      expect(key).toBe(SHOWN_REVIEWS_KEY);
      return fields.set(field, value).size;
    },
    hdel: async (_key, field) => Number(fields.delete(field)),
  };
  return { fields, redis };
};

const review: ShownReview = {
  token: reviewTokenFrom('AAAAbbbbCCCCdddd'),
  runId: 'run-1',
  dagId: 'newsletter',
  nodeId: 'review',
  opening: 'opening-1',
  text: 'the text',
  whole: true,
  state: { phase: 'waiting' },
  alarmed: [],
  messages: [{ chatId: 7, messageId: 8 }],
  questions: [],
  outputs: [],
};
const APPROVED: ShownReview = { ...review, state: { phase: 'approved', said: null } };

describe('createShownReviews', () => {
  it('keeps a review until it is removed', async () => {
    const shown = createShownReviews(hashes().redis);
    expect(await shown.find(review.token)).toBeNull();
    await shown.save(review);
    await shown.save(APPROVED);
    expect(await shown.all()).toEqual([APPROVED]);
    expect(await shown.find(review.token)).toEqual(APPROVED);
    await shown.remove(review.token);
    expect(await shown.all()).toEqual([]);
  });

  it('drops an entry it cannot read, and says so without its content', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { fields, redis } = hashes();
    const shown = createShownReviews(redis);
    await shown.save(review);
    fields.set('damaged', '{"text":"private"');
    expect(await shown.all()).toEqual([review]);
    expect([...fields.keys()]).toEqual([review.token]);
    expect(warn.mock.calls.flat().join()).not.toContain('private');
    warn.mockRestore();
  });
});
