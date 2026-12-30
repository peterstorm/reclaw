import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

const callback = (state: string, code = 'code-1'): string =>
  `https://bank.example/callback?code=${code}&state=${state}`;

/** The bank: what it gives can be changed between syncs, and what it was asked is kept. */
const setUp = (granted: Consent = consent({ a: 'uid-a' })) => {
  const bank = {
    consent: granted,
    rows: ok<readonly unknown[]>([row('1'), row('2')]) as Result<readonly unknown[], BankError>,
    failing: new Map<string, BankError>(),
    asked: [] as { uid: string; window: FetchWindow }[],
    codes: [] as string[],
    now: START,
  };
  const gateway: BankGateway = {
    startAuthorization: async (_bank, state) => ok(`https://auth.example/${state}`),
    openConsent: async (code) => {
      bank.codes.push(code);
      return ok(bank.consent);
    },
    balances: async () => ok([{ type: 'CLBD', hundredths: 500000, currency: 'DKK' }]),
    transactions: async (uid, window) => {
      bank.asked.push({ uid, window });
      const failure = bank.failing.get(uid);
      return failure === undefined ? bank.rows : err(failure);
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
    expect(await acceptConsent(ports, callback('state-1'))).toEqual({
      ok: false,
      error: expect.stringContaining('control panel'),
    });
    expect(ledger.consents()).toEqual([]);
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

  it('keeps what it has when the bank gives nothing', async () => {
    const { bank, ports, stored } = await linked();
    bank.rows = ok([]);
    await syncBank(ports, 'all');
    expect(stored()).toHaveLength(2);
  });

  it('carries an account over to a new consent, with its history read again', async () => {
    const { bank, ledger, ports, stored } = await linked(consent({ a: 'uid-a', b: 'uid-b' }));
    bank.consent = consent({ a: 'uid-a2' }, 'session-2');
    await linkBank(ports, JYSKE_BANK, 'state-2');
    await acceptConsent(ports, callback('state-2', 'code-2'));
    bank.asked = [];
    await syncBank(ports, 'all');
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

  it('stores the balance of the day', async () => {
    const { ledger } = await linked();
    expect(ledger.latestBalances('a')).toEqual({
      date: '2026-12-30',
      balances: [{ type: 'CLBD', hundredths: 500000, currency: 'DKK' }],
    });
    expect(ledger.latestBalances('unknown')).toBeNull();
  });
});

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
  it('is readable by its owner only, and is still there when opened again', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bank-ledger-'));
    try {
      const path = join(dir, 'bank', 'bank.sqlite');
      openBankLedger(path).rememberAuthorization('state-1', START);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, 'bank')).mode & 0o777).toBe(0o700);
      expect(openBankLedger(path).knowsAuthorization('state-1')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
