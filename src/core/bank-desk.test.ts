import { describe, expect, it } from 'vitest';
import {
  BANK_MISSING_ADDRESS,
  BANK_USAGE,
  type BankAccountStatus,
  formatBankAuthorize,
  formatBankLink,
  formatBankReplies,
  formatBankStatus,
  formatBankSync,
  parseBankCommand,
} from './bank-desk.js';
import type { AccountSync } from './bank.js';

describe('parseBankCommand', () => {
  it.each(['/bank', '/BANK', '  /bank  ', '/bank status', '/BANK STATUS'])(
    'parses %j as status',
    (text) => {
      expect(parseBankCommand(text)).toEqual({ ok: true, value: { kind: 'status' } });
    },
  );

  it.each(['/bank sync', '/BANK SYNC', '  /bank   sync  '])('parses %j as sync', (text) => {
    expect(parseBankCommand(text)).toEqual({ ok: true, value: { kind: 'sync' } });
  });

  it.each(['/bank link', '/BANK LINK'])('parses %j as link', (text) => {
    expect(parseBankCommand(text)).toEqual({ ok: true, value: { kind: 'link' } });
  });

  it('parses /bank authorize with a plain or quoted callback URL', () => {
    const url = 'https://bank.peterstorm.io/callback?code=abc&state=xyz';
    expect(parseBankCommand(`/bank authorize ${url}`)).toEqual({
      ok: true,
      value: { kind: 'authorize', address: url },
    });
    expect(parseBankCommand(`/bank authorize '${url}'`)).toEqual({
      ok: true,
      value: { kind: 'authorize', address: url },
    });
    expect(parseBankCommand(`/bank authorize "${url}"`)).toEqual({
      ok: true,
      value: { kind: 'authorize', address: url },
    });
  });

  it.each(['/bank authorize', '/bank AUTHORIZE   ', "/bank authorize ''", '/bank authorize ""'])(
    'rejects %j as missing-address',
    (text) => {
      expect(parseBankCommand(text)).toEqual({ ok: false, error: { kind: 'missing-address' } });
    },
  );

  it.each([
    '/bank unknown',
    '/bank status extra',
    '/bank sync now',
    '/bank link extra',
    '/bank authorize https://a.example extra',
  ])('rejects %j as usage', (text) => {
    expect(parseBankCommand(text)).toEqual({ ok: false, error: { kind: 'usage' } });
  });

  it.each(['/banking', '/banks', '/bank2', 'check /bank', 'hello'])(
    'returns null for non-bank message %j',
    (text) => {
      expect(parseBankCommand(text)).toBeNull();
    },
  );

  it('exports usage strings naming /bank subcommands', () => {
    expect(BANK_USAGE).toContain('/bank');
    expect(BANK_USAGE).toContain('sync');
    expect(BANK_MISSING_ADDRESS).toContain('/bank authorize');
  });
});

describe('formatBankStatus', () => {
  const NOW = new Date('2027-01-01T11:00:00Z');

  it('guides the user when nothing is linked yet', () => {
    expect(formatBankStatus([], [], NOW)).toBe(
      'No bank accounts linked yet. Run /bank link to connect.',
    );
  });

  it('formats active and expired consents plus per-type balances without summing them', () => {
    const consents = [
      { bankName: 'Jyske Bank', validUntil: new Date('2027-06-28T02:57:34Z') },
      { bankName: 'Old Bank', validUntil: new Date('2026-12-30T00:00:00Z') },
    ];
    const accounts: readonly BankAccountStatus[] = [
      {
        account: 'Totalkonto …1878',
        bank: 'Jyske Bank',
        covered: true,
        syncedAt: new Date('2027-01-01T05:40:00Z'),
        balances: {
          date: '2027-01-01',
          balances: [
            { type: 'ITAV', hundredths: 75778, currency: 'DKK' },
            { type: 'FWAV', hundredths: 8400, currency: 'DKK' },
          ],
        },
      },
      {
        account: 'Totalkonto …9999',
        bank: 'Old Bank',
        covered: false,
        syncedAt: null,
        balances: null,
      },
    ];
    const text = formatBankStatus(consents, accounts, NOW);
    expect(text).toContain('Jyske Bank: access until 2027-06-28 (178 days left)');
    expect(text).toContain('Old Bank: access ended on 2026-12-30 — run /bank link to reconnect');
    expect(text).toContain('• Totalkonto …1878 — last sync 2027-01-01');
    expect(text).toContain('  ITAV 757.78 DKK (2027-01-01)');
    expect(text).toContain('  FWAV 84.00 DKK (2027-01-01)');
    expect(text).toContain('• Totalkonto …9999 (not covered) — never synced');
    expect(text).toContain('  no balances stored yet');
  });

  it('uses singular "1 day left" when one day remains', () => {
    const consents = [{ bankName: 'Jyske Bank', validUntil: new Date('2027-01-02T10:00:00Z') }];
    expect(formatBankStatus(consents, [], NOW)).toContain('(1 day left)');
  });
});

describe('formatBankSync', () => {
  const ACCOUNTS: readonly BankAccountStatus[] = [
    {
      account: 'Totalkonto …1878',
      bank: 'Jyske Bank',
      covered: true,
      syncedAt: new Date('2027-01-01T11:20:00Z'),
      balances: {
        date: '2027-01-01',
        balances: [{ type: 'ITAV', hundredths: 75778, currency: 'DKK' }],
      },
    },
  ];

  it('handles empty account list', () => {
    expect(formatBankSync([], [])).toBe('No linked bank accounts to sync.');
  });

  it('summarizes added booked rows and balances on success', () => {
    const results: readonly AccountSync[] = [
      { kind: 'synced', label: 'Totalkonto …1878', added: 3, unreadable: [] },
    ];
    const text = formatBankSync(results, ACCOUNTS);
    expect(text).toContain('Bank sync complete (+3 booked):');
    expect(text).toContain('• Totalkonto …1878: +3 booked');
    expect(text).toContain('  ITAV 757.78 DKK (2027-01-01)');
  });

  it('reports unreadable rows, failures, and not-covered accounts', () => {
    const results: readonly AccountSync[] = [
      { kind: 'synced', label: 'Totalkonto …1878', added: 0, unreadable: ['row 1: bad amount'] },
      {
        kind: 'failed',
        label: 'Totalkonto …1845',
        error: { kind: 'consent-ended', code: 'EXPIRED_SESSION' },
        unreadable: [],
      },
      { kind: 'not-covered', label: 'Totalkonto …1886' },
    ];
    const text = formatBankSync(results, ACCOUNTS);
    expect(text).toContain('Bank sync finished with errors:');
    expect(text).toContain('1 unreadable (row 1: bad amount)');
    expect(text).toContain(
      '• Totalkonto …1845: failed — the bank access has ended (EXPIRED_SESSION)',
    );
    expect(text).toContain('• Totalkonto …1886: not covered by current consent');
  });

  it('reports skipped when every account is not-covered', () => {
    const results: readonly AccountSync[] = [{ kind: 'not-covered', label: 'Totalkonto …1886' }];
    expect(formatBankSync(results, [])).toContain('Bank sync skipped (no covered accounts):');
  });
});

describe('formatBankLink and formatBankAuthorize', () => {
  it('formats MitID link instructions', () => {
    const text = formatBankLink('https://enablebanking.com/auth/123');
    expect(text).toContain('https://enablebanking.com/auth/123');
    expect(text).toContain('/bank authorize <address>');
  });

  it('prefixes authorize output with Bank linked', () => {
    const text = formatBankAuthorize(
      [{ kind: 'synced', label: 'Totalkonto …1878', added: 12, unreadable: [] }],
      [],
    );
    expect(text).toContain('Bank linked.');
    expect(text).toContain('Bank sync complete (+12 booked):');
  });
});

describe('formatBankReplies', () => {
  it('keeps short replies in one message', () => {
    expect(formatBankReplies('short')).toEqual(['short']);
  });

  it('splits oversized replies into <= 4096 character chunks without losing text', () => {
    const long = Array.from({ length: 120 }, (_, i) => `• Account ${i}: ${'x'.repeat(40)}`).join(
      '\n',
    );
    const chunks = formatBankReplies(long);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(4096);
    expect(chunks.join('')).toBe(long);
  });
});
