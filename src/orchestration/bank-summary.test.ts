import { describe, expect, it } from 'vitest';
import type { LedgerAccount } from '../core/bank-ports.js';
import type { StoredTransaction } from '../core/bank.js';
import { parseWatchlist } from '../core/grocery-watchlist.js';
import { parseCategoryNote } from '../core/spending-categories.js';
import { parseMonth } from '../core/spending.js';
import { err } from '../core/types.js';
import {
  type DailyPorts,
  type SummaryPorts,
  runDailySpending,
  runMonthlySummary,
  summariseMonth,
} from './bank-summary.js';

const account = (id: string, syncedAt: Date | null): LedgerAccount => ({
  id,
  uid: id,
  bankName: 'Bank',
  label: id,
  number: null,
  history: syncedAt === null ? { kind: 'due', syncedAt } : { kind: 'read', syncedAt },
});

const purchase: StoredTransaction = {
  key: 'row',
  accountId: 'a',
  state: 'booked',
  date: '2027-01-01',
  hundredths: -5000,
  currency: 'DKK',
  counterparty: 'Corner Shop',
  text: '',
  mcc: null,
  firstSeenAt: new Date('2027-01-02T05:40:00Z'),
};

const AFTER = new Date('2027-02-04T05:40:00Z');

const ports = (fields: Partial<SummaryPorts> = {}, accounts = [account('a', AFTER)]) => {
  const asked: string[][] = [];
  const all: SummaryPorts = {
    ledger: {
      accounts: () => accounts,
      transactions: (from, to) => {
        asked.push([from, to]);
        return [purchase];
      },
    },
    readRules: async () => parseCategoryNote('## Groceries in shops\n- Corner Shop'),
    now: () => new Date('2027-02-04T06:00:00Z'),
    ...fields,
  };
  return { asked, all };
};

describe('the monthly summary', () => {
  it('is about the month before the run, from everything the ledger has', async () => {
    const { asked, all } = ports();
    expect(await runMonthlySummary(all)).toEqual({
      kind: 'message',
      text: expect.stringMatching(/^📊 January 2027\n.*Groceries in shops: 50 kr/s),
    });
    expect(asked).toEqual([['1970-01-01', '2027-01-31']]);
  });

  it('is about another month when asked', async () => {
    const wanted = parseMonth('2026-12') ?? undefined;
    expect(await summariseMonth(ports().all, wanted)).toMatchObject({
      ok: true,
      value: expect.stringContaining('December 2026'),
    });
  });

  it.each([
    ['every account was read after it', [AFTER, AFTER], false],
    [
      'one account was last read on its last evening',
      [AFTER, new Date('2027-01-31T22:30:00Z')],
      true,
    ],
    // Half past midnight on 1 February in Copenhagen.
    ['the last read was just after it', [new Date('2027-01-31T23:30:00Z')], false],
    ['one account was never read', [AFTER, null], true],
    ['there is no account', [], true],
  ])('says whether the month is complete: %s', async (_, reads, incomplete) => {
    const accounts = reads.map((read, i) => account(`account-${i}`, read));
    const summary = await summariseMonth(ports({}, accounts).all);
    expect(summary.ok && summary.value.includes('Not complete')).toBe(incomplete);
  });

  it('is not held back by an account that the consent no longer covers', async () => {
    const dropped = { ...account('dropped', new Date('2026-10-01T05:40:00Z')), uid: null };
    const summary = await summariseMonth(ports({}, [account('a', AFTER), dropped]).all);
    // One purchase in the 31 days of January. It once read "about 7 a week".
    expect(summary.ok && summary.value).toContain('1 purchase, about 0 a week');
    expect(summary.ok && summary.value).not.toMatch(/Not complete|no longer covers/);
  });

  it('says when an account was lost in the month', async () => {
    const dropped = { ...account('dropped', new Date('2027-01-09T23:30:00Z')), uid: null };
    const never = { ...account('never', null), uid: null };
    const summary = await summariseMonth(ports({}, [account('a', AFTER), dropped, never]).all);
    expect(summary.ok && summary.value).toContain('Not counted after 10 January: an account');
    expect(summary.ok && summary.value).not.toContain('Not complete');
  });

  it('is not complete when no account is covered', async () => {
    const summary = await summariseMonth(ports({}, [{ ...account('a', AFTER), uid: null }]).all);
    expect(summary.ok && summary.value).toContain('Not complete');
  });

  it('tells the user what to mend in the note', async () => {
    const { all } = ports({ readRules: async () => err({ kind: 'missing' }) });
    expect(await runMonthlySummary(all)).toEqual({
      kind: 'message',
      text: '📊 No monthly summary: the vault has no note personal/finance/spending-categories.md',
    });
  });
});

describe('the daily message', () => {
  const history = { ...purchase, key: 'history' };
  const news = {
    ...purchase,
    key: 'news',
    date: '2027-02-03',
    firstSeenAt: new Date('2027-02-04T05:40:00Z'),
  };
  const balancesOn = (date: string) => () => ({
    date,
    balances: [
      { type: 'ITAV', hundredths: 100_000, currency: 'DKK' },
      { type: 'FWAV', hundredths: 80_000, currency: 'DKK' },
    ],
  });
  const daily = (fields: Partial<DailyPorts['ledger']> = {}): DailyPorts => ({
    ...ports().all,
    readWatchlist: async () => parseWatchlist('## Weekly purchases in shops\n- 4'),
    ledger: {
      accounts: () => [account('a', AFTER)],
      transactions: () => [history, news],
      latestBalances: balancesOn('2027-02-04'),
      ...fields,
    },
  });

  it('tells what was booked, from all the ledger holds, and again on a retry', async () => {
    const asked: string[][] = [];
    const run = daily({
      transactions: (from, to) => {
        asked.push([from, to]);
        return [history, news];
      },
    });
    const first = await runDailySpending(run);
    expect(first).toEqual({
      kind: 'message',
      text: expect.stringMatching(/^🧾 Newly booked: 50 kr\n.*not booked yet: 200 kr$/s),
    });
    expect(await runDailySpending(run)).toEqual(first);
    expect(asked[0]).toEqual(['1970-01-01', '9999-12-31']);
  });

  it('holds the week against the goals of the watchlist', async () => {
    expect(await runDailySpending(daily())).toMatchObject({
      text: expect.stringContaining('• Goal 4 purchases in shops: 1 made, 3 left'),
    });
  });

  it('is silent when nothing was booked', async () => {
    expect(await runDailySpending(daily({ transactions: () => [history] }))).toEqual({
      kind: 'silent',
    });
  });

  it.each([
    ['an older read', { latestBalances: balancesOn('2027-02-03') }],
    ['an account without balances', { latestBalances: () => null }],
  ])('shows no reserved money of %s', async (_, fields) => {
    const outcome = await runDailySpending(daily(fields));
    expect(outcome).toMatchObject({ text: expect.stringContaining('Newly booked: 50 kr') });
    expect(outcome).toMatchObject({ text: expect.not.stringContaining('Reserved') });
  });

  it('tells the user what to mend in the note', async () => {
    const run = { ...daily(), readRules: async () => err({ kind: 'missing' } as const) };
    expect(await runDailySpending(run)).toEqual({
      kind: 'message',
      text: '🧾 No daily spending message: the vault has no note personal/finance/spending-categories.md',
    });
  });
});
