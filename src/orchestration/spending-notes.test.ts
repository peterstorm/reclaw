import { describe, expect, it } from 'vitest';
import type { LedgerAccount } from '../core/bank-ports.js';
import type { StoredTransaction } from '../core/bank.js';
import { parseWatchlist } from '../core/grocery-watchlist.js';
import { parseCategoryNote } from '../core/spending-categories.js';
import { err } from '../core/types.js';
import type { VaultNote } from '../core/vault-content.js';
import { type SpendingNotesPorts, runSpendingNotes, writeSpendingNotes } from './spending-notes.js';

const NOW = new Date('2027-02-10T06:05:00Z');
const account = (id: string, uid: string | null): LedgerAccount => ({
  id,
  uid,
  bankName: 'Bank',
  label: id,
  number: null,
  history: { kind: 'read', syncedAt: NOW },
});
const purchase: StoredTransaction = {
  key: 'row',
  accountId: 'a',
  state: 'booked',
  date: '2027-02-02',
  hundredths: -5000,
  currency: 'DKK',
  counterparty: 'Corner Shop',
  text: '',
  mcc: null,
  firstSeenAt: NOW,
};
const held = (accountId: string, hundredths: number) => ({
  accountId,
  date: '2027-02-10',
  balances: ['ITAV', 'FWAV'].map((type) => ({ type, hundredths, currency: 'DKK' })),
});

/** A vault in memory that, as the real one, tells which notes changed. */
const vault = () => {
  const notes = new Map<string, string>();
  const save = async (all: readonly VaultNote[]) => {
    const changed = all.filter((n) => notes.get(n.relativePath) !== n.content);
    for (const n of changed) notes.set(n.relativePath, n.content);
    return changed.map((n) => n.relativePath);
  };
  return { notes, save };
};

const ports = (fields: Partial<SpendingNotesPorts> = {}): SpendingNotesPorts => ({
  ledger: {
    accounts: () => [account('a', 'uid'), account('lost', null)],
    transactions: () => [purchase],
    balances: () => [held('a', 700_00), held('lost', 900_00)],
  },
  receipts: { receipts: () => [] },
  readRules: async () => parseCategoryNote('## Groceries in shops\n- Corner Shop'),
  readWatchlist: async () => parseWatchlist('## Weekly food budget\n- 1,000 kr'),
  save: vault().save,
  now: () => NOW,
  ...fields,
});

describe('the spending notes', () => {
  it('are written once, and a second run changes nothing', async () => {
    const { notes, save } = vault();
    const run = ports({ save });
    expect(await writeSpendingNotes(run)).toEqual({
      ok: true,
      value: ['personal/spending/overview.md', 'personal/spending/2027-02.md'],
    });
    expect(await writeSpendingNotes(run)).toEqual({ ok: true, value: [] });
    // The account that the bank access no longer covers stands still, so it is not in the sum.
    expect(notes.get('personal/spending/overview.md')).toContain('cards: **700 kr**');
    expect(notes.get('personal/spending/overview.md')).toContain('budget of 1,000 kr a week');
  });

  it('are silent when they are written', async () => {
    expect(await runSpendingNotes(ports())).toEqual({ kind: 'silent' });
  });

  it.each([
    ['spending-categories', { readRules: async () => err({ kind: 'missing' } as const) }],
    ['grocery-watchlist', { readWatchlist: async () => err({ kind: 'missing' } as const) }],
  ])('tell the user what to mend in %s, and write nothing', async (name, fields) => {
    const { notes, save } = vault();
    expect(await runSpendingNotes(ports({ ...fields, save }))).toEqual({
      kind: 'message',
      text: `📒 The spending notes were not updated: the vault has no note personal/finance/${name}.md`,
    });
    expect(notes.size).toBe(0);
  });

  it('fail when the vault cannot be written, so that the scheduler tries again', async () => {
    const save = async () => Promise.reject(new Error('disk full'));
    await expect(runSpendingNotes(ports({ save }))).rejects.toThrow('disk full');
  });
});
