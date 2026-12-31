import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { BankGateway } from '../core/bank-ports.js';
import { type BankError, type Consent, type FetchWindow, JYSKE_BANK } from '../core/bank.js';
import { type Result, err, ok } from '../core/types.js';
import { openBankLedger } from '../infra/bank-ledger.js';
import {
  type BankPorts,
  acceptConsent,
  linkBank,
  runScheduledSync,
  syncBank,
} from './bank-sync.js';

// The ledger is the real one, in memory: its SQL is half of what "syncing twice" means.

const START = new Date('2026-12-30T05:40:00Z');
const daysLater = (days: number): Date => new Date(START.getTime() + days * 24 * 60 * 60 * 1000);

const row = (reference: string, fields: Record<string, unknown> = {}) => ({
  entry_reference: reference,
  transaction_amount: { currency: 'DKK', amount: '10.00' },
  credit_debit_indicator: 'DBIT',
  status: 'BOOK',
  booking_date: '2026-12-29',
  creditor: { name: `Shop ${reference}` },
  ...fields,
});

const consent = (uids: Readonly<Record<string, string>>, sessionId = 'session-1'): Consent => ({
  sessionId,
  bankName: JYSKE_BANK.name,
  validUntil: daysLater(180),
  accounts: Object.entries(uids).map(([id, uid]) => ({
    id,
    uid,
    label: `Account ${id}`,
    number: `DK-${id}`,
    currency: 'DKK',
  })),
});

/** A row the parser cannot read. */
const badRow = row('bad', { booking_date: null });

const callback = (state: string, code = 'code-1'): string =>
  `https://bank.example/callback?code=${code}&state=${state}`;

/** The bank: what it gives can be changed between syncs, and what it was asked is kept. */
const setUp = (granted: Consent = consent({ a: 'uid-a' })) => {
  const bank = {
    consent: granted,
    rows: ok<readonly unknown[]>([row('1'), row('2')]) as Result<readonly unknown[], BankError>,
    /** A failure for `<uid>`, or for one of its calls: `<uid> history`, `since` or `balances`. */
    failing: new Map<string, BankError>(),
    authorization: ok('https://auth.example/') as Result<string, BankError>,
    opening: undefined as BankError | undefined,
    asked: [] as { uid: string; window: FetchWindow }[],
    codes: [] as string[],
    now: START,
  };
  const answer = <T>(uid: string, call: string, given: Result<T, BankError>) => {
    const failure = bank.failing.get(uid) ?? bank.failing.get(`${uid} ${call}`);
    return failure === undefined ? given : err(failure);
  };
  const gateway: BankGateway = {
    startAuthorization: async (_bank, state) =>
      bank.authorization.ok ? ok(`${bank.authorization.value}${state}`) : bank.authorization,
    openConsent: async (code) => {
      bank.codes.push(code);
      return bank.opening === undefined ? ok(bank.consent) : err(bank.opening);
    },
    balances: async (uid) =>
      answer(uid, 'balances', ok([{ type: 'CLBD', hundredths: 500000, currency: 'DKK' }])),
    transactions: async (uid, window) => {
      bank.asked.push({ uid, window });
      return answer(uid, window.kind, bank.rows);
    },
  };
  const ledger = openBankLedger(':memory:');
  const ports: BankPorts = { gateway, ledger, now: () => bank.now };
  const stored = () => ledger.transactions('2000-01-01', '2100-01-01');
  return { bank, ledger, ports, stored };
};

/** Linked and synced once. */
const linked = async (granted?: Consent) => {
  const world = setUp(granted);
  await linkBank(world.ports, JYSKE_BANK, 'state-1');
  expect(await acceptConsent(world.ports, callback('state-1'))).toMatchObject({ ok: true });
  await syncBank(world.ports, 'all');
  return world;
};

describe('linking the bank', () => {
  it('accepts the callback of a link made here, once', async () => {
    const { bank, ports } = setUp(consent({ a: 'uid-a', b: 'uid-b' }));
    expect(await linkBank(ports, JYSKE_BANK, 'state-1')).toEqual(
      ok('https://auth.example/state-1'),
    );
    expect(await acceptConsent(ports, callback('state-1'))).toEqual(ok(2));
    expect(await acceptConsent(ports, callback('state-1'))).toMatchObject({ ok: false });
    expect(bank.codes).toEqual(['code-1']);
  });

  it("never spends the code of someone else's callback", async () => {
    const { bank, ports } = setUp();
    await linkBank(ports, JYSKE_BANK, 'state-1');
    expect(await acceptConsent(ports, callback('forged'))).toMatchObject({ ok: false });
    expect(bank.codes).toEqual([]);
  });

  it('says so when the app has no linked account', async () => {
    const { ledger, ports } = setUp(consent({}));
    await linkBank(ports, JYSKE_BANK, 'state-1');
    expect(await acceptConsent(ports, callback('state-1'))).toEqual(err({ kind: 'no-accounts' }));
    expect(ledger.consents()).toEqual([]);
  });

  it('leaves the link open when the bank refuses, so the address can be tried again', async () => {
    const { bank, ledger, ports } = setUp();
    bank.opening = { kind: 'unreachable', message: 'timeout' };
    await linkBank(ports, JYSKE_BANK, 'state-1');
    expect(await acceptConsent(ports, callback('state-1'))).toEqual(
      err({ kind: 'bank', error: bank.opening }),
    );
    expect(ledger.consents()).toEqual([]);
    bank.opening = undefined;
    expect(await acceptConsent(ports, callback('state-1'))).toEqual(ok(1));
  });

  it('remembers no link that was never started', async () => {
    const { bank, ledger, ports } = setUp();
    bank.authorization = err({ kind: 'unreachable', message: 'timeout' });
    expect(await linkBank(ports, JYSKE_BANK, 'state-1')).toEqual(bank.authorization);
    expect(ledger.knowsAuthorization('state-1')).toBe(false);
  });
});

describe('syncing', () => {
  it('reads all history first, then only what is recent', async () => {
    const { bank, ports } = await linked();
    bank.now = daysLater(1);
    await syncBank(ports, 'all');
    expect(bank.asked.map(({ window }) => window)).toEqual([
      { kind: 'history' },
      { kind: 'since', from: '2026-12-20' },
      { kind: 'since', from: '2026-12-20' },
    ]);
  });

  it('stores each transaction once, however often it is fetched', async () => {
    const { bank, ports, stored } = await linked();
    bank.rows = ok([row('2', { creditor: { name: 'Shop 2, Amager' } }), row('3')]);
    const [again] = await syncBank(ports, 'all');
    const [third] = await syncBank(ports, 'all');
    expect(again).toMatchObject({ kind: 'synced', added: 1 });
    expect(third).toMatchObject({ kind: 'synced', added: 0 });
    expect(stored().map((t) => t.counterparty)).toEqual(['Shop 1', 'Shop 2, Amager', 'Shop 3']);
  });

  it('keeps the time a row was first seen, which is when the answer had come', async () => {
    const { bank, ledger, ports, stored } = await linked();
    const first = stored().map((t) => t.firstSeenAt);
    expect(first).toEqual([START, START]);
    const began = daysLater(1);
    const answered = new Date(began.getTime() + 60_000);
    bank.now = began;
    bank.rows = ok([row('1'), row('2'), row('3')]);
    const balances: BankGateway['balances'] = async (uid) => {
      bank.now = answered;
      return ports.gateway.balances(uid);
    };
    await syncBank({ ...ports, gateway: { ...ports.gateway, balances } }, 'all');
    expect(stored().map((t) => t.firstSeenAt)).toEqual([...first, answered]);
    // The sync itself is of the day it began.
    expect(ledger.accounts()[0]?.history.syncedAt).toEqual(began);
  });

  it('takes both answers of a history sync for one read', async () => {
    const world = setUp();
    await linkBank(world.ports, JYSKE_BANK, 'state-1');
    await acceptConsent(world.ports, callback('state-1'));
    const transactions: BankGateway['transactions'] = async (uid, window) => {
      if (window.kind === 'since') {
        world.bank.now = new Date(START.getTime() + 60_000);
        world.bank.rows = ok([row('1'), row('2'), row('3')]);
      }
      return world.ports.gateway.transactions(uid, window);
    };
    await syncBank({ ...world.ports, gateway: { ...world.ports.gateway, transactions } }, 'all');
    expect(world.stored().map((t) => t.firstSeenAt)).toEqual([START, START, START]);
  });

  it('replaces a pending purchase by the booked one', async () => {
    const { bank, ports, stored } = await linked();
    bank.rows = ok([row('9', { status: 'PDNG', entry_reference: null })]);
    await syncBank(ports, 'all');
    expect(stored().filter((t) => t.state === 'pending')).toHaveLength(1);
    bank.rows = ok([row('9')]);
    await syncBank(ports, 'all');
    expect(stored().map((t) => t.state)).toEqual(['booked', 'booked', 'booked']);
  });

  it('finds the bills to come, which the full history leaves out', async () => {
    const { bank, ports, stored } = setUp();
    const bill = row('', { status: 'PDNG', entry_reference: null, booking_date: '2027-01-04' });
    const gateway: BankGateway = {
      ...ports.gateway,
      transactions: async (_uid, window) =>
        window.kind === 'history' ? bank.rows : ok([row('2'), bill]),
    };
    await linkBank(ports, JYSKE_BANK, 'state-1');
    await acceptConsent(ports, callback('state-1'));
    const [result] = await syncBank({ ...ports, gateway }, 'all');
    expect(result).toMatchObject({ kind: 'synced', added: 2 });
    expect(stored().map(({ state, date }) => [state, date])).toEqual([
      ['booked', '2026-12-29'],
      ['booked', '2026-12-29'],
      ['pending', '2027-01-04'],
    ]);
  });

  it.each(['since', 'balances'])(
    'keeps the history it read when the %s call after it fails',
    async (call) => {
      const { bank, ledger, ports, stored } = setUp();
      await linkBank(ports, JYSKE_BANK, 'state-1');
      await acceptConsent(ports, callback('state-1'));
      bank.rows = ok([row('old', { booking_date: '2024-01-02' }), badRow, row('new')]);
      bank.failing.set(`uid-a ${call}`, { kind: 'unreachable', message: 'timeout' });
      expect(await syncBank(ports, 'all')).toEqual([
        {
          kind: 'failed',
          label: 'Account a …DK-a',
          error: { kind: 'unreachable', message: 'timeout' },
          unreadable: ['row bad: booked without a date'],
        },
      ]);
      expect(ledger.accounts()[0]?.history).toEqual({ kind: 'due', syncedAt: null });

      // The next day the bank gives only what is recent.
      bank.failing.clear();
      bank.now = daysLater(1);
      bank.rows = ok([row('new')]);
      bank.asked = [];
      expect(await syncBank(ports, 'due')).toMatchObject([{ kind: 'synced', added: 0 }]);
      expect(bank.asked.map(({ window }) => window.kind)).toEqual(['history', 'since']);
      expect(stored().map((t) => t.counterparty)).toEqual(['Shop old', 'Shop new']);
      expect(ledger.accounts()[0]?.history).toEqual({ kind: 'read', syncedAt: daysLater(1) });
    },
  );

  it('stores no pending row of a history answer, which the dated answer may contradict', async () => {
    const { bank, ports, stored } = setUp();
    await linkBank(ports, JYSKE_BANK, 'state-1');
    await acceptConsent(ports, callback('state-1'));
    bank.rows = ok([row('9', { status: 'PDNG' })]);
    bank.failing.set('uid-a since', { kind: 'unreachable', message: 'timeout' });
    await syncBank(ports, 'all');
    expect(stored()).toEqual([]);
  });

  it('keeps what it has when the bank gives nothing', async () => {
    const { bank, ports, stored } = await linked();
    bank.rows = ok([]);
    await syncBank(ports, 'all');
    expect(stored()).toHaveLength(2);
  });

  it('carries an account over to a new consent, with its history read again', async () => {
    const { bank, ledger, ports, stored } = await linked(consent({ a: 'uid-a', b: 'uid-b' }));
    bank.rows = ok([row('9', { status: 'PDNG' })]);
    await syncBank(ports, 'all');
    expect(stored().filter((t) => t.state === 'pending')).toHaveLength(2);
    bank.rows = ok([]);
    bank.consent = consent({ a: 'uid-a2' }, 'session-2');
    await linkBank(ports, JYSKE_BANK, 'state-2');
    await acceptConsent(ports, callback('state-2', 'code-2'));
    // What will happen to b's reservation is no longer known; a's is replaced by the next sync.
    expect(stored().filter((t) => t.state === 'pending')).toMatchObject([{ accountId: 'a' }]);
    bank.asked = [];
    expect(await syncBank(ports, 'all')).toMatchObject([
      { kind: 'synced' },
      { kind: 'not-covered', label: 'Account b …DK-b' },
    ]);
    expect(bank.asked).toEqual([
      { uid: 'uid-a2', window: { kind: 'history' } },
      { uid: 'uid-a2', window: { kind: 'since', from: '2026-12-20' } },
    ]);
    expect(ledger.accounts().map(({ id, uid }) => [id, uid])).toEqual([
      ['a', 'uid-a2'],
      ['b', null],
    ]);
    expect(stored()).toHaveLength(4);
  });

  it('keeps all it had when an answer cannot be stored, and can store the next one', async () => {
    const { bank, ledger, ports, stored } = await linked();
    bank.rows = ok([row('9', { status: 'PDNG' })]);
    await syncBank(ports, 'all');
    const before = stored();
    const unstorable = {
      read: { transactions: [], unreadable: [] },
      balances: [{ type: 'CLBD', hundredths: Number.NaN, currency: 'DKK' }],
      today: '2026-12-31',
      seenAt: daysLater(1),
    };
    expect(() => ledger.saveSync('a', unstorable, daysLater(1))).toThrow('NOT NULL');
    expect(stored()).toEqual(before);
    expect(await syncBank(ports, 'all')).toMatchObject([{ kind: 'synced' }]);
  });

  it('stores the balance of the day', async () => {
    const { ledger } = await linked();
    expect(ledger.latestBalances('a')).toEqual({
      date: '2026-12-30',
      balances: [{ type: 'CLBD', hundredths: 500000, currency: 'DKK' }],
    });
    expect(ledger.latestBalances('unknown')).toBeNull();
  });

  it('gives each read day of an account once, with all its balances', async () => {
    const { bank, ledger, ports } = await linked(consent({ a: 'uid-a', b: 'uid-b' }));
    const both = (hundredths: number) =>
      ['FWAV', 'ITAV'].map((type) => ({ type, hundredths, currency: 'DKK' }));
    const balances: BankGateway['balances'] = async (uid) =>
      ok(both(uid === 'uid-a' ? 1_00 : 2_00));
    bank.now = daysLater(1);
    await syncBank({ ...ports, gateway: { ...ports.gateway, balances } }, 'all');
    expect(ledger.balances()).toEqual([
      { accountId: 'a', ...firstDay },
      { accountId: 'b', ...firstDay },
      { accountId: 'a', date: '2026-12-31', balances: both(1_00) },
      { accountId: 'b', date: '2026-12-31', balances: both(2_00) },
    ]);
  });
});

const firstDay = {
  date: '2026-12-30',
  balances: [{ type: 'CLBD', hundredths: 500000, currency: 'DKK' }],
};

describe('the daily run', () => {
  it('is silent when it read everything', async () => {
    const { bank, ports } = await linked();
    bank.now = daysLater(1);
    expect(await runScheduledSync(ports)).toEqual({ kind: 'silent' });
  });

  it('fails for a retry, which reads only the account that failed', async () => {
    const { bank, ports } = await linked(consent({ a: 'uid-a', b: 'uid-b' }));
    bank.now = daysLater(1);
    bank.asked = [];
    bank.failing.set('uid-a', { kind: 'unreachable', message: 'timeout' });
    await expect(runScheduledSync(ports)).rejects.toThrow(
      'Account a …DK-a: Enable Banking could not',
    );
    bank.failing.clear();
    expect(await runScheduledSync(ports)).toEqual({ kind: 'silent' });
    expect(bank.asked.map(({ uid }) => uid)).toEqual(['uid-a', 'uid-b', 'uid-a']);
  });

  it('reads the history of a new consent, also when the account was read that day', async () => {
    const { bank, ports } = await linked();
    await linkBank(ports, JYSKE_BANK, 'state-2');
    await acceptConsent(ports, callback('state-2', 'code-2'));
    bank.asked = [];
    await runScheduledSync(ports);
    expect(bank.asked.map(({ window }) => window.kind)).toEqual(['history', 'since']);
  });

  it('repeats the warning about a missing row until the run that reaches the user', async () => {
    const { bank, ports } = await linked(consent({ a: 'uid-a', b: 'uid-b' }));
    bank.now = daysLater(1);
    bank.rows = ok([badRow]);
    bank.failing.set('uid-b', { kind: 'unreachable', message: 'timeout' });
    const warning = 'Account a …DK-a: 1 transactions could not be read';
    const attempt = runScheduledSync(ports);
    await expect(attempt).rejects.toThrow('Account b …DK-b: Enable Banking could not');
    await expect(attempt).rejects.toThrow(warning);
    bank.failing.clear();
    bank.rows = ok([]);
    expect(await runScheduledSync(ports)).toEqual({
      kind: 'message',
      text: expect.stringContaining(warning),
    });
    bank.now = daysLater(2);
    expect(await runScheduledSync(ports)).toEqual({ kind: 'silent' });
  });

  it('asks the user when the consent has ended, and does not retry', async () => {
    const { bank, ports } = await linked();
    bank.now = daysLater(1);
    bank.failing.set('uid-a', { kind: 'consent-ended', code: 'REVOKED_SESSION' });
    expect(await runScheduledSync(ports)).toEqual({
      kind: 'message',
      text: expect.stringContaining('link bank'),
    });
  });
});

describe('the ledger file', () => {
  it('keeps a full-history answer as it came, the unreadable rows too', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bank-ledger-'));
    try {
      const path = join(dir, 'bank.sqlite');
      const { bank, ports } = setUp();
      const ledger = openBankLedger(path);
      await linkBank({ ...ports, ledger }, JYSKE_BANK, 'state-1');
      await acceptConsent({ ...ports, ledger }, callback('state-1'));
      const answer = [row('1'), badRow, 'not a row'];
      bank.rows = ok(answer);
      bank.failing.set('uid-a since', { kind: 'unreachable', message: 'timeout' });
      await syncBank({ ...ports, ledger }, 'all');
      ledger.close();
      const db = new DatabaseSync(path, { readOnly: true });
      const kept = db.prepare('SELECT rows FROM history_answer').all();
      db.close();
      expect(kept).toEqual([{ rows: JSON.stringify(answer) }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is readable by its owner only, and is still there when opened again', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bank-ledger-'));
    try {
      const path = join(dir, 'bank', 'bank.sqlite');
      const ledger = openBankLedger(path);
      ledger.rememberAuthorization('state-1', START);
      ledger.close();
      expect(() => ledger.accounts()).toThrow();
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, 'bank')).mode & 0o777).toBe(0o700);
      expect(openBankLedger(path).knowsAuthorization('state-1')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
