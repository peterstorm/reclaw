// ─── Clock ────────────────────────────────────────────────────────────────────
//
// Timezone-aware wall-clock helpers. Pure: a Date instant plus an IANA timezone
// in, formatted strings out. Centralizes the "what day/date is it locally"
// question so callers never mix UTC and server-local time — the two disagree for
// any instant in the window between local midnight and the UTC offset (e.g. a
// 00:30 Europe/Copenhagen instant is the *previous* UTC day).

import type { IsoDate } from './iso-date.js';

/**
 * The local calendar date as `YYYY-MM-DD` for an instant in the given IANA
 * timezone. `en-CA` renders dates in ISO `YYYY-MM-DD` order.
 */
export function localDate(instant: Date, timeZone: string): IsoDate {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(instant) as IsoDate;
}

/**
 * The local day-of-week name (e.g. `"Sunday"`) for an instant in the given IANA
 * timezone.
 */
export function localDayOfWeek(instant: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'long',
  }).format(instant);
}

const MS_PER_HOUR = 60 * 60 * 1000;

const wallTimeAsUtc = (instant: number, formatter: Intl.DateTimeFormat): number => {
  const parts = formatter.formatToParts(new Date(instant));
  const value = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((part) => part.type === type)?.value ?? '0');
  return Date.UTC(
    value('year'),
    value('month') - 1,
    value('day'),
    value('hour'),
    value('minute'),
    value('second'),
  );
};

/**
 * The UTC instant of local midnight (`00:00`) for a local calendar date in an
 * IANA timezone.
 *
 * Converts the wall-clock time with the Intl offset at the naive instant and
 * then at the first guess (the two passes handle DST). If local midnight does
 * not exist — some zones spring forward at `00:00`, as Chile does — the first
 * instant whose local date is `date` is returned instead, found by bisection.
 */
export function localMidnightUtc(date: string, timeZone: string): Date {
  const naive = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(naive)) throw new RangeError(`Invalid local date: ${date}`);

  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const offsetAt = (instant: number): number => wallTimeAsUtc(instant, formatter) - instant;
  const firstGuess = naive - offsetAt(naive);
  const secondGuess = naive - offsetAt(firstGuess);
  const candidate = new Date(secondGuess);
  if (localDate(candidate, timeZone) === date) return candidate;

  // The local midnight fell in a DST gap or fold: find the first instant whose
  // local calendar date is `date`. Local dates only move forward over time, so
  // the predicate is monotone and can be bisected to the second.
  let lowSeconds = Math.floor((naive - 18 * MS_PER_HOUR) / 1000);
  let highSeconds = Math.ceil((naive + 18 * MS_PER_HOUR) / 1000);
  while (lowSeconds < highSeconds) {
    const midSeconds = Math.floor((lowSeconds + highSeconds) / 2);
    if (localDate(new Date(midSeconds * 1000), timeZone) < date) {
      lowSeconds = midSeconds + 1;
    } else {
      highSeconds = midSeconds;
    }
  }
  const found = new Date(lowSeconds * 1000);
  return localDate(found, timeZone) === date ? found : candidate;
}
