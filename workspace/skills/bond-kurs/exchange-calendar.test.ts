import { spawnSync } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

// exchange-calendar.jq is pure jq; each test evaluates one expression with the module included,
// exactly as fetch.sh does (`jq -L <dir>` + `include "exchange-calendar"`).

const LIB = dirname(fileURLToPath(import.meta.url));
const hasJq = spawnSync('jq', ['--version']).status === 0;

const evalJq = (expr: string): unknown => {
  const run = spawnSync('jq', ['-n', '-c', '-L', LIB, `include "exchange-calendar"; ${expr}`], {
    encoding: 'utf-8',
    maxBuffer: 16 * 1024 * 1024, // the exhaustive year sweep prints ~1.4 MB, over the 1 MB default
  });
  if (run.status !== 0) throw new Error(`jq failed: ${run.stderr}`);
  const parsed: unknown = JSON.parse(run.stdout);
  return parsed;
};

const yearRows = z.array(
  z.object({
    y: z.number().int(),
    easter: z.string(),
    closed: z.array(z.object({ date: z.string(), name: z.string() })),
  }),
);

// One formatter for the ~18,000 dates below: a new one for each made the sweep time out under load.
const WEEKDAY = new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: 'UTC' });

/** ISO weekday name in UTC: the module works on calendar dates, not instants. */
const weekday = (iso: string): string => WEEKDAY.format(new Date(`${iso}T00:00:00Z`));

describe.skipIf(!hasJq)('exchange-calendar.jq', () => {
  // The whole Gregorian range the algorithm is defined for, in one jq call: exhaustive, not sampled.
  const rows = yearRows.parse(
    evalJq('[range(1583; 4100) | {y: ., easter: easter_sunday(.), closed: cph_closed_days(.)}]'),
  );

  it('places Easter on a Sunday between 22 March and 25 April in every Gregorian year', () => {
    for (const { y, easter } of rows) {
      expect(easter.startsWith(`${y}-`)).toBe(true);
      expect(weekday(easter)).toBe('Sunday');
      expect(easter.slice(5) >= '03-22' && easter.slice(5) <= '04-25').toBe(true);
    }
  });

  it('matches published Easter dates, including the earliest and latest possible', () => {
    const known: Readonly<Record<number, string>> = {
      2024: '2024-03-31',
      2025: '2025-04-20',
      2026: '2026-04-05',
      2027: '2027-03-28',
      2028: '2028-04-16',
      2038: '2038-04-25', // latest possible
      2285: '2285-03-22', // earliest possible
    };
    for (const [y, date] of Object.entries(known)) {
      expect(rows.find((r) => r.y === Number(y))?.easter).toBe(date);
    }
  });

  it('puts every moveable closure on its fixed weekday', () => {
    const expected: Readonly<Record<string, string>> = {
      'Maundy Thursday': 'Thursday',
      'Good Friday': 'Friday',
      'Easter Monday': 'Monday',
      'Ascension Day': 'Thursday',
      'Day after Ascension': 'Friday',
      'Whit Monday': 'Monday',
    };
    for (const { closed } of rows) {
      for (const { date, name } of closed) {
        const day = expected[name];
        if (day !== undefined) expect(weekday(date)).toBe(day);
      }
    }
  });

  it('names the Copenhagen closures Cboe lists for 2026-27', () => {
    const confirmed: Readonly<Record<string, string>> = {
      '2026-12-24': 'Christmas Eve',
      '2026-12-25': 'Christmas Day',
      '2026-12-31': "New Year's Eve",
      '2027-01-01': "New Year's Day",
      '2027-03-25': 'Maundy Thursday',
      '2027-03-26': 'Good Friday',
      '2027-03-29': 'Easter Monday',
      '2027-05-06': 'Ascension Day',
      '2027-05-07': 'Day after Ascension',
      '2027-05-17': 'Whit Monday',
      '2027-12-24': 'Christmas Eve',
      '2027-12-31': "New Year's Eve",
    };
    for (const [date, name] of Object.entries(confirmed)) {
      expect(evalJq(`cph_holiday("${date}")`)).toBe(name);
    }
  });

  it('returns null on ordinary business days', () => {
    for (const date of [
      '2026-12-17',
      '2026-12-23',
      '2026-12-28',
      '2027-01-04',
      '2027-03-24',
      '2027-03-30',
    ]) {
      expect(evalJq(`cph_holiday("${date}")`)).toBeNull();
    }
  });
});
