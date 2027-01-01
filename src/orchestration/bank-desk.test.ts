import { describe, expect, it, vi } from 'vitest';
import { BANK_MISSING_ADDRESS, BANK_USAGE } from '../core/bank-desk.js';
import type { BankGateway, BankLedger, LedgerAccount } from '../core/bank-ports.js';
import { makeTelegramUserId, ok } from '../core/types.js';
import type { BankLedgerRunner, BankPortsRunner } from '../infra/bank-ports.js';
import { BANK_BUSY, BANK_ONLY_IN_PRIVATE, type BankDeskDeps, createBankDesk } from './bank-desk.js';

const uidResult = makeTelegramUserId(111222333);
if (!uidResult.ok) throw new Error(uidResult.error);
const AUTHORIZED_CHAT = uidResult.value;
const OTHER_CHAT = 99988877;
const PLAIN = { plain: true, noPreview: true };
const NOW = new Date('2027-01-01T11:30:00Z');

const ACCOUNT: LedgerAccount = {
  id: 'acct-1',
  uid: 'uid-1',
  bankName: 'Jyske Bank',
  label: 'Totalkonto',
  number: 'DK5450190001681878',
  history: { kind: 'read', syncedAt: new Date('2027-01-01T05:40:00Z') },
};

function makeFakeLedger(overrides: Partial<BankLedger> = {}): BankLedger {
  const knownStates = new Set<string>();
  return {
    rememberAuthorization: vi.fn((state) => {
      knownStates.add(state);
    }),
    knowsAuthorization: vi.fn((state) => knownStates.has(state)),
    saveConsent: vi.fn(),
    consents: vi.fn(() => [
      {
        sessionId: 'sess-1',
        bankName: 'Jyske Bank',
        validUntil: new Date('2027-06-28T02:57:34Z'),
      },
    ]),
    accounts: vi.fn(() => [ACCOUNT]),
    keepHistory: vi.fn(),
    saveHistory: vi.fn(() => 0),
    saveSync: vi.fn(() => 2),
    unreadable: vi.fn(() => []),
    transactions: vi.fn(() => []),
    latestBalances: vi.fn(() => ({
      date: '2027-01-01',
      balances: [
        { type: 'ITAV', hundredths: 75778, currency: 'DKK' },
        { type: 'FWAV', hundredths: 8400, currency: 'DKK' },
      ],
    })),
    balances: vi.fn(() => []),
    close: vi.fn(),
    ...overrides,
  };
}

function makeFakeGateway(overrides: Partial<BankGateway> = {}): BankGateway {
  return {
    startAuthorization: vi.fn().mockResolvedValue(ok('https://enablebanking.com/auth/1')),
    openConsent: vi.fn().mockResolvedValue(
      ok({
        sessionId: 'sess-2',
        bankName: 'Jyske Bank',
        validUntil: new Date('2027-06-30T00:00:00Z'),
        accounts: [
          {
            id: 'acct-1',
            uid: 'uid-1',
            label: 'Totalkonto',
            number: 'DK5450190001681878',
            currency: 'DKK',
          },
        ],
      }),
    ),
    balances: vi.fn().mockResolvedValue(
      ok([
        { type: 'ITAV', hundredths: 75778, currency: 'DKK' },
        { type: 'FWAV', hundredths: 8400, currency: 'DKK' },
      ]),
    ),
    transactions: vi.fn().mockResolvedValue(ok([])),
    ...overrides,
  };
}

function makeDesk(overrides: Partial<BankDeskDeps> = {}) {
  const ledger = makeFakeLedger();
  const gateway = makeFakeGateway();
  const telegram = {
    sendMessage: vi.fn().mockResolvedValue(undefined),
    sendChunkedMessage: vi.fn().mockResolvedValue(undefined),
  };
  const withLedgerSpy = vi.fn();
  const withPortsSpy = vi.fn();
  const withLedger: BankLedgerRunner = async (work) => {
    withLedgerSpy();
    return work(ledger);
  };
  const withPorts: BankPortsRunner = async (work) => {
    withPortsSpy();
    return work({ gateway, ledger, now: () => NOW });
  };
  const desk = createBankDesk({
    withLedger,
    withPorts,
    telegram,
    chatIds: [AUTHORIZED_CHAT],
    newState: () => 'state-123',
    now: () => NOW,
    ...overrides,
  });
  return { desk, ledger, gateway, telegram, withLedger: withLedgerSpy, withPorts: withPortsSpy };
}

describe('createBankDesk', () => {
  it('refuses /bank in unauthorized chats without touching ledger or gateway', async () => {
    const { desk, telegram, withLedger, withPorts } = makeDesk();
    await desk.handle(OTHER_CHAT, { ok: true, value: { kind: 'sync' } });
    expect(telegram.sendMessage).toHaveBeenCalledWith(OTHER_CHAT, BANK_ONLY_IN_PRIVATE, PLAIN);
    expect(withLedger).not.toHaveBeenCalled();
    expect(withPorts).not.toHaveBeenCalled();
  });

  it('reports usage and missing-address errors in plain text', async () => {
    const { desk, telegram } = makeDesk();
    await desk.handle(AUTHORIZED_CHAT, { ok: false, error: { kind: 'usage' } });
    expect(telegram.sendMessage).toHaveBeenCalledWith(AUTHORIZED_CHAT, BANK_USAGE, PLAIN);

    await desk.handle(AUTHORIZED_CHAT, { ok: false, error: { kind: 'missing-address' } });
    expect(telegram.sendMessage).toHaveBeenCalledWith(AUTHORIZED_CHAT, BANK_MISSING_ADDRESS, PLAIN);
  });

  it('handles /bank status using only the local ledger (no credentials)', async () => {
    const { desk, telegram, withLedger, withPorts } = makeDesk();
    await desk.handle(AUTHORIZED_CHAT, { ok: true, value: { kind: 'status' } });
    expect(withLedger).toHaveBeenCalledOnce();
    expect(withPorts).not.toHaveBeenCalled();
    expect(telegram.sendChunkedMessage).toHaveBeenCalledWith(
      AUTHORIZED_CHAT,
      [expect.stringContaining('Totalkonto …1878')],
      PLAIN,
    );
  });

  it('handles /bank sync forcing all accounts even when already synced today', async () => {
    const { desk, gateway, telegram } = makeDesk();
    await desk.handle(AUTHORIZED_CHAT, { ok: true, value: { kind: 'sync' } });
    expect(gateway.transactions).toHaveBeenCalledWith('uid-1', {
      kind: 'since',
      from: '2026-12-22',
    });
    expect(telegram.sendChunkedMessage).toHaveBeenCalledWith(
      AUTHORIZED_CHAT,
      [expect.stringContaining('Bank sync complete (+2 booked):')],
      PLAIN,
    );
  });

  it('handles /bank link and stores authorization state', async () => {
    const { desk, ledger, telegram } = makeDesk();
    await desk.handle(AUTHORIZED_CHAT, { ok: true, value: { kind: 'link' } });
    expect(ledger.rememberAuthorization).toHaveBeenCalledWith('state-123', NOW);
    expect(telegram.sendChunkedMessage).toHaveBeenCalledWith(
      AUTHORIZED_CHAT,
      [expect.stringContaining('https://enablebanking.com/auth/1')],
      PLAIN,
    );
  });

  it('handles /bank authorize by accepting consent and syncing immediately', async () => {
    const { desk, ledger, gateway, telegram } = makeDesk();
    await desk.handle(AUTHORIZED_CHAT, { ok: true, value: { kind: 'link' } });
    await desk.handle(AUTHORIZED_CHAT, {
      ok: true,
      value: {
        kind: 'authorize',
        address: 'https://bank.peterstorm.io/callback?code=c1&state=state-123',
      },
    });
    expect(gateway.openConsent).toHaveBeenCalledWith('c1');
    expect(ledger.saveConsent).toHaveBeenCalledOnce();
    expect(gateway.transactions).toHaveBeenCalledOnce();
    expect(telegram.sendChunkedMessage).toHaveBeenLastCalledWith(
      AUTHORIZED_CHAT,
      [expect.stringContaining('Bank linked.')],
      PLAIN,
    );
  });

  it('rejects /bank authorize with an unknown state without calling the gateway', async () => {
    const { desk, gateway, telegram } = makeDesk();
    await desk.handle(AUTHORIZED_CHAT, {
      ok: true,
      value: {
        kind: 'authorize',
        address: 'https://bank.peterstorm.io/callback?code=c1&state=unknown',
      },
    });
    expect(gateway.openConsent).not.toHaveBeenCalled();
    expect(telegram.sendChunkedMessage).toHaveBeenCalledWith(
      AUTHORIZED_CHAT,
      [expect.stringContaining('Bank authorization failed:')],
      PLAIN,
    );
  });

  it('rejects a second overlapping mutating bank call with BANK_BUSY and releases after', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ledger = makeFakeLedger();
    const gateway = makeFakeGateway({
      transactions: vi.fn(async () => {
        await gate;
        return ok([]);
      }),
    });
    const { desk, telegram } = makeDesk({
      withPorts: async (work) => work({ gateway, ledger, now: () => NOW }),
    });

    const first = desk.handle(AUTHORIZED_CHAT, { ok: true, value: { kind: 'sync' } });
    await desk.handle(AUTHORIZED_CHAT, { ok: true, value: { kind: 'sync' } });
    expect(telegram.sendMessage).toHaveBeenCalledWith(AUTHORIZED_CHAT, BANK_BUSY, PLAIN);

    release();
    await first;

    // After completion, a subsequent sync runs normally.
    await desk.handle(AUTHORIZED_CHAT, { ok: true, value: { kind: 'sync' } });
    expect(gateway.transactions).toHaveBeenCalledTimes(2);
  });

  it('catches infrastructure errors (e.g. missing credentials) and reports them cleanly', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { desk, telegram } = makeDesk({
      withPorts: async () => {
        throw new Error('ENOENT: app.json');
      },
    });
    await desk.handle(AUTHORIZED_CHAT, { ok: true, value: { kind: 'sync' } });
    expect(telegram.sendChunkedMessage).toHaveBeenCalledWith(
      AUTHORIZED_CHAT,
      ['Bank sync failed: ENOENT: app.json'],
      PLAIN,
    );
    expect(consoleSpy).toHaveBeenCalled();
    consoleSpy.mockRestore();
  });
});
