import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Consent } from '../src/core/bank.js';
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
    env: { ...process.env, HOME: home },
  });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
};

// Each test starts Bun, which takes seconds on a loaded machine.
describe.skipIf(!hasBun)('bank command', { timeout: 30_000 }, () => {
  it('answers for the period it is given', () => {
    const answer = bank('spending', '--from', '2026-01-01', '--to', '2026-01-31');
    expect(answer).toMatchObject({ status: 0, stderr: '' });
    expect(JSON.parse(answer.stdout)).toEqual({ from: '2026-01-01', to: '2026-01-31', payees: [] });
  });

  it('prints what became of each account, and fails when none could be read', () => {
    // The newest consent leaves the only account out, so nothing is asked of the bank.
    const ledger = openBankLedger(join(home, '.local/state/reclaw/bank/bank.sqlite'));
    const account = { id: 'a', uid: 'uid-a', label: 'Budget', number: null, currency: 'DKK' };
    const consent = (accounts: Consent['accounts']): Consent => ({
      sessionId: 'session-1',
      bankName: 'Bank',
      validUntil: new Date('2027-01-01T00:00:00Z'),
      accounts,
    });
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
    [['nonsense'], 'usage: bank.ts'],
  ])('refuses %j with the reason and prints nothing', (args, reason) => {
    expect(bank(...args)).toEqual({
      status: 1,
      stdout: '',
      stderr: expect.stringContaining(reason),
    });
  });
});
