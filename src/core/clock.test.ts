import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { localDate, localDayOfWeek, localMidnightUtc } from './clock.js';
import { isoDateSchema } from './iso-date.js';

const CPH = 'Europe/Copenhagen';

describe('localDate', () => {
  it('formats as YYYY-MM-DD', () => {
    expect(localDate(new Date('2026-06-13T12:00:00Z'), CPH)).toBe('2026-06-13');
  });

  it('uses the local calendar date, not the UTC date, near midnight', () => {
    // 22:00 UTC on 2026-06-13 is 00:00 on 2026-06-14 in Copenhagen (UTC+2, summer).
    // This is the exact window where cortex-prune (00:00 local) fires — the UTC date
    // would be the *previous* day.
    const instant = new Date('2026-06-13T22:00:00Z');
    expect(localDate(instant, CPH)).toBe('2026-06-14');
    expect(instant.toISOString().slice(0, 10)).toBe('2026-06-13'); // what the old UTC code returned
  });

  it('is timezone-sensitive for the same instant', () => {
    const instant = new Date('2026-06-13T22:00:00Z');
    expect(localDate(instant, CPH)).toBe('2026-06-14');
    expect(localDate(instant, 'America/New_York')).toBe('2026-06-13'); // 18:00 EDT, still the 13th
  });
});

describe('localMidnightUtc', () => {
  const midnight = (date: string, timeZone = CPH): string =>
    localMidnightUtc(isoDateSchema.parse(date), timeZone).toISOString();

  it('converts local midnight in winter (CET) to UTC', () => {
    expect(midnight('2026-01-15')).toBe('2026-01-14T23:00:00.000Z');
  });

  it('converts local midnight in summer (CEST) to UTC', () => {
    expect(midnight('2026-06-13')).toBe('2026-06-12T22:00:00.000Z');
  });

  it('uses the offset in force at local midnight on both DST transition days', () => {
    // Spring forward happens at 02:00 local, so midnight is still CET (+1).
    expect(midnight('2026-03-29')).toBe('2026-03-28T23:00:00.000Z');
    // Fall back happens at 03:00 local, so midnight is still CEST (+2).
    expect(midnight('2026-10-25')).toBe('2026-10-24T22:00:00.000Z');
  });

  it('rolls over the year at local midnight', () => {
    expect(midnight('2026-01-01')).toBe('2025-12-31T23:00:00.000Z');
    expect(midnight('2027-01-01')).toBe('2026-12-31T23:00:00.000Z');
  });

  it('returns the first instant of a day whose midnight falls in a DST gap', () => {
    // Chile skips 2024-09-08 00:00 -> 01:00, so the local day starts at 04:00Z.
    expect(midnight('2024-09-08', 'America/Santiago')).toBe('2024-09-08T04:00:00.000Z');
  });

  it('returns the first instant after a calendar date that was skipped', () => {
    // Samoa skipped 2011-12-30 entirely, jumping from the 29th to the 31st.
    expect(midnight('2011-12-30', 'Pacific/Apia')).toBe('2011-12-30T10:00:00.000Z');
  });

  it('handles a non-European zone and UTC', () => {
    expect(midnight('2026-02-01', 'America/New_York')).toBe('2026-02-01T05:00:00.000Z');
    expect(midnight('2026-02-01', 'UTC')).toBe('2026-02-01T00:00:00.000Z');
  });

  it('returns the first instant on the requested local date for every day and zone', () => {
    const day = fc
      .integer({ min: 0, max: 3650 })
      .map((offset) =>
        isoDateSchema.parse(
          new Date(Date.UTC(2020, 0, 1) + offset * 86_400_000).toISOString().slice(0, 10),
        ),
      );
    fc.assert(
      fc.property(
        day,
        fc.constantFrom(CPH, 'America/New_York', 'America/Santiago', 'UTC', 'Asia/Tokyo'),
        (date, tz) => {
          const result = localMidnightUtc(date, tz);
          expect(localDate(result, tz)).toBe(date);
          expect(localDate(new Date(result.getTime() - 1000), tz)).not.toBe(date);
        },
      ),
    );
  });
});

describe('localDayOfWeek', () => {
  it('returns the full weekday name in the given timezone', () => {
    expect(localDayOfWeek(new Date('2026-06-13T12:00:00Z'), CPH)).toBe('Saturday');
  });

  it('agrees with localDate across the local-midnight boundary', () => {
    // The bug this replaces: date computed in UTC, day-of-week computed in local time,
    // so they disagreed near midnight. Both must reflect the same local instant.
    const instant = new Date('2026-06-13T22:00:00Z'); // 2026-06-14 00:00 Copenhagen, a Sunday
    expect(localDate(instant, CPH)).toBe('2026-06-14');
    expect(localDayOfWeek(instant, CPH)).toBe('Sunday');
  });
});
