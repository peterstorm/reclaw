import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  MAX_DRAFT_ID,
  STOPPED_BEFORE_REPLY,
  STOPPED_MARKER,
  draftIdFrom,
  parseDraftId,
  stoppedReply,
} from './turn-stop.js';

describe('parseDraftId', () => {
  it('accepts every positive safe integer and returns it unchanged', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER }), (n) => {
        expect(parseDraftId(n)).toBe(n);
      }),
    );
  });

  it('rejects zero, negatives, fractions and non-numbers', () => {
    for (const raw of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '7', null, undefined]) {
      expect(parseDraftId(raw)).toBeNull();
    }
  });
});

describe('draftIdFrom', () => {
  it('mints a non-zero id within the 32-bit range', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: MAX_DRAFT_ID }), (n) => {
        const id = draftIdFrom(n);
        expect(id).toBeGreaterThan(0);
        expect(id).toBeLessThanOrEqual(MAX_DRAFT_ID);
      }),
    );
  });

  it('refuses 0, which Telegram silently ignores, and values past the range', () => {
    expect(() => draftIdFrom(0)).toThrow();
    expect(() => draftIdFrom(MAX_DRAFT_ID + 1)).toThrow();
  });
});

describe('stoppedReply', () => {
  it('keeps what was written and ends with the stop marker', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1 }).filter((s) => s.trim().length > 0),
        (partial) => {
          const reply = stoppedReply(partial);
          expect(reply.startsWith(partial.trim())).toBe(true);
          expect(reply.endsWith(STOPPED_MARKER)).toBe(true);
        },
      ),
    );
  });

  it('says the turn stopped before replying when nothing was written', () => {
    for (const blank of ['', '   ', '\n\t']) expect(stoppedReply(blank)).toBe(STOPPED_BEFORE_REPLY);
  });
});
