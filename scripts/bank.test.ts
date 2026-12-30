import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Consent, readTransactions } from '../src/core/bank.js';
import { openBankLedger } from '../src/infra/bank-ledger.js';

const hasBun = spawnSync('bun', ['--version']).status === 0;

/** An empty home: the command makes its own ledger there and never meets the real one. */
let home = '';
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bank-cli-'));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const bank = (...args: string[]) => {
  const run = spawnSync('bun', ['scripts/bank.ts', ...args], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home, RECLAW_VAULT_ROOT: join(home, 'vault') },
  });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
};

const writeCategoryNote = (text: string): void => {
  mkdirSync(join(home, 'vault/personal/finance'), { recursive: true });
  writeFileSync(join(home, 'vault/personal/finance/spending-categories.md'), text);
};

const openLedger = () => openBankLedger(join(home, '.local/state/reclaw/bank/bank.sqlite'));

const account = { id: 'a', uid: 'uid-a', label: 'Budget', number: null, currency: 'DKK' };
const consent = (accounts: Consent['accounts']): Consent => ({
  sessionId: 'session-1',
  bankName: 'Bank',
  validUntil: new Date('2027-01-01T00:00:00Z'),
  accounts,
});

/** Purchases booked in January 2026. */
const spend = (...purchases: readonly (readonly [payee: string, kroner: number])[]): void => {
  const rows = purchases.map(([name, kroner], i) => ({
    entry_reference: `row-${i}`,
    transaction_amount: { currency: 'DKK', amount: `${kroner}.00` },
    credit_debit_indicator: 'DBIT',
    status: 'BOOK',
    booking_date: '2026-01-10',
    creditor: { name },
  }));
  const today = '2026-02-01';
  const ledger = openLedger();
  ledger.saveConsent(consent([account]), 'state-1');
  const read = readTransactions(rows, today);
  const at = new Date(`${today}T06:00:00Z`);
  ledger.saveSync('a', { read, today, balances: [], seenAt: at }, at);
  ledger.close();
};

// Each test starts Bun, which takes seconds on a loaded machine.
describe.skipIf(!hasBun)('bank command', { timeout: 30_000 }, () => {
  it('answers for the period it is given, by category', () => {
    writeCategoryNote('## Transport\n- Bus\n');
    spend(['Bus 1', 20], ['Bus 2', 10], ['Who Knows', 5]);
    const answer = bank('spending', '--from', '2026-01-01', '--to', '2026-01-31');
    expect(answer).toMatchObject({ status: 0, stderr: '' });
    expect(JSON.parse(answer.stdout)).toEqual({
      from: '2026-01-01',
      to: '2026-01-31',
      categories: [
        {
          category: 'Transport',
          spent: '30.00 DKK',
          count: 2,
          payees: [
            { payee: 'Bus 1', spent: '20.00 DKK', count: 1 },
            { payee: 'Bus 2', spent: '10.00 DKK', count: 1 },
          ],
        },
        {
          category: null,
          spent: '5.00 DKK',
          count: 1,
          payees: [{ payee: 'Who Knows', spent: '5.00 DKK', count: 1 }],
        },
      ],
    });
  });

  it('prints the message about a month as text', () => {
    writeCategoryNote('## Transport\n- Bus\n');
    spend(['Bus', 20]);
    const answer = bank('summary', '--month', '2026-01');
    expect(answer).toMatchObject({ status: 0, stderr: '' });
    expect(answer.stdout).toMatch(/^📊 January 2026\n.*• Transport: 20 kr\n$/s);
  });

  it('says so when there is no message for this morning, and how far it knows', () => {
    writeCategoryNote('## Transport\n- Bus\n');
    spend(['Bus', 20]);
    expect(bank('daily')).toEqual({
      status: 0,
      stderr: '',
      stdout:
        'No message this morning: the ledger has nothing newly booked.\nNot up to date: an account was last read on 1 February.\n',
    });
  });

  it('prints what became of each account, and fails when none could be read', () => {
    // The newest consent leaves the only account out, so nothing is asked of the bank.
    const ledger = openLedger();
    ledger.saveConsent(consent([account]), 'state-1');
    ledger.saveConsent(consent([]), 'state-2');
    ledger.close();
    const app = join(home, '.config/reclaw/enable-banking');
    mkdirSync(app, { recursive: true });
    const appId = '00000000-0000-4000-8000-000000000000';
    writeFileSync(
      join(app, 'app.json'),
      JSON.stringify({ appId, redirectUrl: 'https://bank.example/callback' }),
    );
    writeFileSync(join(app, 'private.pem'), 'never used');

    const answer = bank('sync');
    expect(answer).toMatchObject({ status: 1, stderr: '' });
    expect(JSON.parse(answer.stdout)).toEqual([{ kind: 'not-covered', label: 'Budget' }]);
  });

  it.each([
    [['spending'], '--from YYYY-MM-DD is required'],
    [['transactions', '--from', '2026-02-31'], 'the day must exist'],
    [['spending', '--from', '2026-02-01', '--to', '2026-01-01'], '--from is after --to'],
    [['spending', '--from', '2026-01-01'], 'the vault has no note'],
    [['summary'], 'the vault has no note'],
    [['daily'], 'the vault has no note'],
    [['summary', '--month', '2026-13'], '--month is YYYY-MM'],
    [['nonsense'], 'usage: bank.ts'],
  ])('refuses %j with the reason and prints nothing', (args, reason) => {
    expect(bank(...args)).toEqual({
      status: 1,
      stdout: '',
      stderr: expect.stringContaining(reason),
    });
  });
});
