import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  MAX_TURN_ID,
  STOPPED_BEFORE_REPLY,
  STOPPED_MARKER,
  parseStopCallback,
  parseTurnId,
  stopCallbackData,
  stoppedReply,
  turnIdFrom,
} from './turn-stop.js';

describe('parseTurnId', () => {
  it('accepts every positive safe integer and returns it unchanged', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER }), (n) => {
        expect(parseTurnId(n)).toBe(n);
      }),
    );
  });

  it('rejects zero, negatives, fractions and non-numbers', () => {
    for (const raw of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '7', null, undefined]) {
      expect(parseTurnId(raw)).toBeNull();
    }
  });
});

describe('turnIdFrom', () => {
  it('mints a non-zero id within the 32-bit range', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: MAX_TURN_ID }), (n) => {
        const id = turnIdFrom(n);
        expect(id).toBeGreaterThan(0);
        expect(id).toBeLessThanOrEqual(MAX_TURN_ID);
      }),
    );
  });

  it('refuses 0, which is not a valid id, and values past the range', () => {
    expect(() => turnIdFrom(0)).toThrow();
    expect(() => turnIdFrom(MAX_TURN_ID + 1)).toThrow();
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

describe('stop callback data', () => {
  it("round-trips every turn id and fits Telegram's 64-byte limit", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: MAX_TURN_ID }), (n) => {
        const id = turnIdFrom(n);
        const data = stopCallbackData(id);
        expect(new TextEncoder().encode(data).length).toBeLessThanOrEqual(64);
        expect(parseStopCallback(data)).toBe(id);
      }),
    );
  });

  it('rejects other callback data and malformed ids', () => {
    for (const data of [
      '',
      'stop:',
      'stop:0',
      'stop:-1',
      'stop:01',
      'stop:1.5',
      'stop:abc',
      'appr:5',
      'stop:5 ',
    ]) {
      expect(parseStopCallback(data)).toBeNull();
    }
  });
});
