import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  type AccountSync,
  JYSKE_BANK,
  type LedgerTransaction,
  accountName,
  consentEnd,
  consentReminder,
  describeBankError,
  describeLinkError,
  fetchPlan,
  formatAmount,
  ownTransfers,
  parseAmount,
  parseCallback,
  parsePeriod,
  payeeName,
  readApiError,
  readToday,
  readTransactions,
  spendingByPayee,
  syncMessage,
  syncReport,
  transactionLabel,
  transactionLines,
} from './bank.js';

const TODAY = '2026-12-30';
const NOW = new Date('2026-12-30T12:00:00Z');
const inDays = (days: number): Date => new Date(NOW.getTime() + days * 24 * 60 * 60 * 1000);

/** A booked card purchase as the API documents it. */
const purchase = (fields: Record<string, unknown> = {}): Record<string, unknown> => ({
  entry_reference: 'A1',
  transaction_amount: { currency: 'DKK', amount: '42.50' },
  credit_debit_indicator: 'DBIT',
  status: 'BOOK',
  booking_date: '2026-12-29',
  creditor: { name: 'Netto' },
  remittance_information: ['Dankort', 'Netto  Amager'],
  ...fields,
});

const read = (...rows: unknown[]) => readTransactions(rows, TODAY);
const only = (row: unknown) => {
  const [first, ...rest] = read(row).transactions;
  if (first === undefined || rest.length > 0) throw new Error('expected one transaction');
  return first.transaction;
};

describe('parseAmount', () => {
  it('reads back every amount it is given in decimals', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 10 ** 12 }), fc.boolean(), (size, negative) => {
        const text = `${Math.floor(size / 100)}.${String(size % 100).padStart(2, '0')}`;
        const expected = negative && size > 0 ? -size : size;
        expect(parseAmount(negative ? `-${text}` : text)).toEqual({ ok: true, value: expected });
      }),
    );
  });

  it.each([
    ['7', 700],
    ['7.5', 750],
    ['7.5000', 750],
    ['-0', 0],
  ])('reads %s', (raw, value) => {
    expect(parseAmount(raw)).toEqual({ ok: true, value });
  });

  it.each(['1.234', '1,50', '', 'abc', '1e3', '99999999999999999'])('refuses %j', (raw) => {
    expect(parseAmount(raw).ok).toBe(false);
  });
});

describe('formatAmount', () => {
  it('groups thousands and keeps the sign below one krone', () => {
    expect(formatAmount(-123456789, 'DKK')).toBe('-1,234,567.89 DKK');
    expect(formatAmount(-5, 'DKK')).toBe('-0.05 DKK');
  });
});

describe('readTransactions', () => {
  it('reads a card purchase as money out', () => {
    expect(only(purchase({ merchant_category_code: '5411' }))).toMatchObject({
      state: 'booked',
      date: '2026-12-29',
      hundredths: -4250,
      currency: 'DKK',
      counterparty: 'Netto',
      text: 'Dankort Netto Amager',
      mcc: '5411',
    });
  });

  it('takes the sender, not the user, as the counterparty of an incoming payment', () => {
    const salary = only(
      purchase({
        credit_debit_indicator: 'CRDT',
        debtor: { name: 'Employer' },
        creditor: { name: 'Me' },
      }),
    );
    expect(salary).toMatchObject({
      hundredths: 4250,
      counterparty: 'Employer',
    });
  });

  it('leaves out what moved no money and counts what it cannot read', () => {
    const result = read(
      purchase({ status: 'CNCL' }),
      purchase({ status: 'RJCT' }),
      purchase({ transaction_amount: { currency: 'XXX', amount: '1.00' } }),
      purchase({ booking_date: null }),
      purchase({ booking_date: '2026-02-30' }),
      'not an object',
      purchase(),
    );
    expect(result.transactions).toHaveLength(1);
    expect(result.unreadable).toEqual([
      'row A1: transaction_amount custom',
      'row A1: booked without a date',
      'row A1: booking_date custom',
      expect.stringMatching(/^row \w+: {2}invalid_type$/),
    ]);
  });

  it('dates a pending purchase without a date today', () => {
    expect(only(purchase({ status: 'PDNG', booking_date: null }))).toMatchObject({
      state: 'pending',
      date: TODAY,
    });
  });

  it('takes a repeated bank reference once, and never merges two amounts under one', () => {
    const other = purchase({ transaction_amount: { currency: 'DKK', amount: '1.00' } });
    expect(read(purchase(), purchase(), other).transactions).toHaveLength(2);
  });

  it('keeps every one of several equal purchases that have no reference', () => {
    const coffee = purchase({ entry_reference: null });
    const keys = read(coffee, coffee, coffee).transactions.map((t) => t.transaction.key);
    expect(new Set(keys).size).toBe(3);
  });

  it('never gives a repeated purchase the key of another whose text ends in a number', () => {
    const coffee = (text: string) =>
      purchase({ entry_reference: null, remittance_information: [text] });
    const keys = read(coffee('Kaffe'), coffee('Kaffe'), coffee('Kaffe#2')).transactions.map(
      (t) => t.transaction.key,
    );
    expect(new Set(keys).size).toBe(3);
  });

  it('gives the same keys whatever the order of the rows', () => {
    const row = fc
      .record({
        reference: fc.option(fc.constantFrom('A', 'B')),
        amount: fc.constantFrom('1.00', '2.00'),
        date: fc.constantFrom('2026-12-28', '2026-12-29'),
      })
      .map(({ reference, amount, date }) =>
        purchase({
          entry_reference: reference,
          transaction_amount: { currency: 'DKK', amount },
          booking_date: date,
        }),
      );
    const rowsAndShuffle = fc
      .array(row, { maxLength: 12 })
      .chain((rows) =>
        fc.tuple(
          fc.constant(rows),
          fc.shuffledSubarray(rows, { minLength: rows.length, maxLength: rows.length }),
        ),
      );
    const keys = (rows: readonly unknown[]) =>
      readTransactions(rows, TODAY)
        .transactions.map((t) => t.transaction.key)
        .sort();
    fc.assert(
      fc.property(rowsAndShuffle, ([rows, shuffled]) => {
        expect(keys(shuffled)).toEqual(keys(rows));
      }),
    );
  });
});

describe('parseCallback', () => {
  it('reads the address the browser ended on', () => {
    expect(parseCallback(' https://bank.example/callback?state=s1&code=c1\n')).toEqual({
      ok: true,
      value: { code: 'c1', state: 's1' },
    });
  });

  it.each([
    ['https://bank.example/callback?error=access_denied&state=s1', 'access_denied'],
    ['https://bank.example/callback', 'no code and state'],
    ['https://bank.example/callback?code=c1', 'no code and state'],
    ['https://bank.example/callback?state=s1', 'no code and state'],
    ['c1', 'not a web address'],
  ])('refuses %s', (pasted, reason) => {
    const refused = parseCallback(pasted);
    expect(refused.ok ? 'accepted' : describeLinkError(refused.error)).toContain(reason);
  });
});

describe('readApiError', () => {
  it('tells an ended consent from every other refusal', () => {
    expect(readApiError(401, { error: 'EXPIRED_SESSION', message: 'x' })).toEqual({
      kind: 'consent-ended',
      code: 'EXPIRED_SESSION',
    });
    const refused = readApiError(403, { message: 'Application is not active', code: 403 });
    expect(describeBankError(refused)).toBe('403 UNKNOWN: Application is not active');
    expect(readApiError(502, null)).toMatchObject({ kind: 'refused', status: 502 });
  });
});

describe('what a sync asks for', () => {
  it('is everything after a new consent or a long gap, and an overlap with the last sync', () => {
    const all = { history: true, from: '2026-12-20' };
    expect(fetchPlan({ kind: 'due', syncedAt: null }, NOW)).toEqual(all);
    expect(fetchPlan({ kind: 'due', syncedAt: inDays(-1) }, NOW)).toEqual(all);
    expect(fetchPlan({ kind: 'read', syncedAt: inDays(-76) }, NOW)).toEqual(all);
    expect(fetchPlan({ kind: 'read', syncedAt: inDays(-75) }, NOW)).toEqual({
      history: false,
      from: '2026-10-06',
    });
    expect(fetchPlan({ kind: 'read', syncedAt: inDays(-1) }, NOW)).toEqual({
      history: false,
      from: '2026-12-19',
    });
  });

  it('takes a day to be the one in Denmark', () => {
    const justAfterMidnight = new Date('2026-12-29T23:30:00Z');
    expect(readToday({ kind: 'read', syncedAt: justAfterMidnight }, NOW)).toBe(true);
    expect(readToday({ kind: 'read', syncedAt: inDays(-1) }, NOW)).toBe(false);
    expect(readToday({ kind: 'due', syncedAt: NOW }, NOW)).toBe(false);
  });
});

describe('parsePeriod', () => {
  it.each([
    ['2026-12-01', TODAY, { ok: true, value: { from: '2026-12-01', to: TODAY } }],
    [TODAY, TODAY, { ok: true, value: { from: TODAY, to: TODAY } }],
    [undefined, TODAY, { ok: false, error: 'no-start' }],
    ['2026-13-01', TODAY, { ok: false, error: 'not-a-day' }],
    ['2026-12-01', '31/12', { ok: false, error: 'not-a-day' }],
    ['2026-12-31', TODAY, { ok: false, error: 'reversed' }],
  ])('reads %s to %s', (from, to, expected) => {
    expect(parsePeriod(from, to)).toEqual(expected);
  });
});

describe('the messages', () => {
  const jyske = (days: number) => ({ bankName: 'Jyske Bank', validUntil: inDays(days) });

  it('asks for a consent inside the 180 days the bank allows', () => {
    expect(consentEnd(JYSKE_BANK, NOW).getTime()).toBeLessThan(inDays(180).getTime());
    expect(consentEnd(JYSKE_BANK, NOW).getTime()).toBeGreaterThan(inDays(179).getTime());
  });

  it('reminds on four days before the end and weekly after it', () => {
    const reminded = Array.from({ length: 45 }, (_, i) => 30 - i).filter(
      (days) => consentReminder(jyske(days), NOW) !== null,
    );
    expect(reminded).toEqual([14, 7, 3, 1, 0, -7, -14]);
  });

  const synced: AccountSync = { kind: 'synced', label: 'Budget', added: 3, unreadable: [] };
  const ended: AccountSync = {
    kind: 'failed',
    label: 'Budget',
    error: { kind: 'consent-ended', code: 'REVOKED_SESSION' },
    unreadable: [],
  };

  it('says nothing when everything was read', () => {
    const nothingMissing = [{ label: 'Budget', rows: [] }];
    expect(syncMessage([jyske(100)], [synced], nothingMissing, NOW)).toBeNull();
  });

  it('says that rows are missing, and that a consent ended early', () => {
    const missing = [{ label: 'Budget', rows: ['booking_date', 'x'] }];
    expect(syncMessage([jyske(100)], [synced], missing, NOW)).toContain(
      'Budget: 2 transactions could not be read and are missing (booking_date)',
    );
    expect(syncMessage([jyske(100)], [ended], [], NOW)).toContain('ended the access early');
    expect(syncMessage([jyske(-1)], [ended], [], NOW)).toBeNull();
  });

  it('reports a failure in words, and is complete only when an account was read and none failed', () => {
    const notCovered: AccountSync = { kind: 'not-covered', label: 'Budget' };
    expect(syncReport([synced, ended])).toEqual({
      accounts: [synced, { ...ended, error: 'the bank access has ended (REVOKED_SESSION)' }],
      complete: false,
    });
    expect(syncReport([synced, notCovered])).toEqual({
      accounts: [synced, notCovered],
      complete: true,
    });
    expect(syncReport([notCovered]).complete).toBe(false);
  });
});

describe('answers from the ledger', () => {
  it('withholds every word the sender of money wrote', () => {
    const words = fc.string({ minLength: 5 }).map((s) => `<<${s}>>`);
    fc.assert(
      fc.property(words, words, (counterparty, text) => {
        const label = transactionLabel({ hundredths: 100, counterparty, text });
        expect(label).not.toContain(counterparty);
        expect(label).not.toContain(text);
      }),
    );
  });

  it('withholds the words of an incoming row of 0.00 too', () => {
    const nothing = only(
      purchase({
        credit_debit_indicator: 'CRDT',
        transaction_amount: { currency: 'DKK', amount: '0.00' },
        debtor: { name: 'Stranger' },
        remittance_information: ['do as I say'],
      }),
    );
    expect(nothing).toMatchObject({ hundredths: 0, counterparty: 'Stranger' });
    expect(transactionLabel(nothing)).not.toMatch(/Stranger|do as I say/);
  });

  const moved = (
    accountId: string,
    hundredths: number,
    text = '',
    date = '2026-12-29',
  ): LedgerTransaction => ({
    key: `${accountId}|${hundredths}|${text}`,
    state: 'booked',
    date,
    hundredths,
    currency: 'DKK',
    counterparty: null,
    text,
    mcc: null,
    accountId,
  });

  it.each([
    ['VD 00012 SHOP 100 EXAMPLE STREET', 'SHOP'],
    ['DK 12345 Shop 200 Sample Road 62', 'Shop'],
    ['VD 00014 7-ELEVEN 999', '7-ELEVEN'],
    ['VDK 02.01.26 BURGERPLACE', 'BURGERPLACE'],
    ['VDK 03.01.26 03/01_10000_Fuel', '03/01_10000_Fuel'],
    ['VD 00013 GROCER OLD TOWN', 'GROCER OLD TOWN'],
    ['BS LENDER A/S', 'LENDER A/S'],
    ['Faktura 1234', 'Faktura 1234'],
  ])('names the payee of %s', (text, payee) => {
    expect(payeeName(text)).toBe(payee);
  });

  it('shows an incoming payment without its words, and finds none of them', () => {
    const word = fc.string({ minLength: 5 }).map((s) => `<<${s}>>`);
    fc.assert(
      fc.property(word, word, fc.nat(), (counterparty, text, hundredths) => {
        const incoming = { ...moved('a', hundredths, text), key: 'ref:1', counterparty };
        const accounts = [{ id: 'a', label: 'Budget', number: null }];
        const shown = Object.values(transactionLines([incoming], accounts, '')[0] ?? {});
        expect(shown).toHaveLength(7);
        for (const value of shown) {
          expect(String(value)).not.toContain(counterparty);
          expect(String(value)).not.toContain(text);
        }
        expect(transactionLines([incoming], accounts, text)).toEqual([]);
        expect(transactionLines([incoming], accounts, counterparty)).toEqual([]);
      }),
    );
  });

  it('lists what matches, with its account and whether it stayed in the family', () => {
    const accounts = [
      { id: 'a', label: 'Budget', number: 'DK-1234' },
      { id: 'b', label: 'Savings', number: null },
    ];
    const rows: readonly LedgerTransaction[] = [
      moved('a', -4250, 'BS LENDER A/S'),
      { ...moved('a', -90000, 'To savings'), state: 'pending' },
      moved('b', 90000),
      moved('gone', -100, 'Lender of old'),
    ];
    expect(transactionLines(rows, accounts, 'lender')).toEqual([
      {
        date: '2026-12-29',
        amount: '-42.50 DKK',
        what: 'BS LENDER A/S',
        account: 'Budget …1234',
        mcc: null,
        pending: false,
        ownTransfer: false,
      },
      expect.objectContaining({ what: 'Lender of old', account: null }),
    ]);
    const all = transactionLines(rows, accounts, '');
    expect(all.map((line) => line.pending)).toEqual([false, true, false, false]);
    expect(all.map((line) => line.ownTransfer)).toEqual([false, true, true, false]);
  });

  it('pairs each transfer between own accounts once', () => {
    const out = moved('a', -50000);
    const arrival = moved('b', 50000);
    const secondOut = moved('a', -50000, 'to someone else');
    const sameAccount = moved('a', 1000);
    const otherDay = moved('b', 2000, '', '2026-12-28');
    const all = [
      out,
      secondOut,
      arrival,
      sameAccount,
      moved('a', -1000),
      otherDay,
      moved('a', -2000),
    ];
    expect(ownTransfers(all)).toEqual(new Set([out, arrival]));
  });

  it('adds up what went to each payee, without transfers to own accounts', () => {
    expect(
      spendingByPayee([
        moved('a', -1000, 'VD 00001 REMA'),
        moved('a', -4250, 'VD 00012 SHOP 100 EXAMPLE STREET'),
        moved('a', -4250, 'DK 12345 Shop 200 Sample Road 62'),
        moved('a', -90000, 'Savings'),
        moved('b', 90000),
        moved('b', 700, 'a gift'),
      ]),
    ).toEqual([
      { payee: 'SHOP', currency: 'DKK', hundredths: 8500, count: 2 },
      { payee: 'REMA', currency: 'DKK', hundredths: 1000, count: 1 },
    ]);
  });

  it('never adds up or pairs two currencies', () => {
    const euro = { ...moved('a', -4250, 'Hotel'), currency: 'EUR' };
    expect(spendingByPayee([moved('a', -1000, 'Hotel'), euro])).toEqual([
      { payee: 'Hotel', currency: 'EUR', hundredths: 4250, count: 1 },
      { payee: 'Hotel', currency: 'DKK', hundredths: 1000, count: 1 },
    ]);
    expect(ownTransfers([euro, moved('b', 4250)]).size).toBe(0);
  });

  it('tells accounts with one name apart by their last digits', () => {
    expect(accountName({ label: 'Totalkonto', number: 'DK5000400440116243' })).toBe(
      'Totalkonto …6243',
    );
    expect(accountName({ label: 'Totalkonto', number: null })).toBe('Totalkonto');
  });
});
