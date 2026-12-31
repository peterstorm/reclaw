#!/usr/bin/env bun
/**
 * bank (I/O shell): link the bank, sync it, and answer questions from the local ledger.
 *
 *   bun scripts/bank.ts link                    print the address to approve with MitID
 *   bun scripts/bank.ts authorize '<address>'   finish with the address the browser ended on, then sync
 *   bun scripts/bank.ts sync                    fetch now (the bank allows about four a day)
 *   bun scripts/bank.ts status                  consents, accounts, balances, last sync
 *   bun scripts/bank.ts transactions --from YYYY-MM-DD [--to YYYY-MM-DD] [--match TEXT]
 *   bun scripts/bank.ts spending     --from YYYY-MM-DD [--to YYYY-MM-DD]
 *   bun scripts/bank.ts summary      [--month YYYY-MM]   the monthly message; without --month, last month
 *   bun scripts/bank.ts daily                   this morning's message about what was newly booked
 *   bun scripts/bank.ts notes                   bring the spending notes in the vault up to date now
 *
 * Env: RECLAW_VAULT_ROOT overrides the vault that has the user's notes and gets the spending notes (default ~/dev/notes/remotevault).
 * Prints JSON, except `summary` and `daily`; amounts are text with their currency. Exit 1 with the reason on stderr, or, when an
 * account could not be synced, in the printed result.
 * The words on an incoming payment are withheld: its sender wrote them (ADR 0020).
 */

import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import {
  type AccountSync,
  BANK_TIME_ZONE,
  JYSKE_BANK,
  accountName,
  describeBankError,
  describeLinkError,
  describePeriodError,
  formatAmount,
  parsePeriod,
  spendingByPayee,
  syncReport,
  transactionLines,
} from '../src/core/bank.js';
import { localDate } from '../src/core/clock.js';
import { CATEGORY_TITLES, describeNoteError } from '../src/core/spending-categories.js';
import { parseMonth, spendingByCategory } from '../src/core/spending.js';
import { BANK_LEDGER_PATH, openBankLedger } from '../src/infra/bank-ledger.js';
import { readCategoryNote } from '../src/infra/category-note.js';
import { enableBankingGateway, loadEnableBankingApp } from '../src/infra/enable-banking.js';
import { saveNotesIn } from '../src/infra/generated-notes.js';
import { GROCERY_LEDGER_PATH, openGroceryLedger } from '../src/infra/grocery-ledger.js';
import { DEFAULT_VAULT_ROOT } from '../src/infra/learning-vault.js';
import { readWatchlistNote } from '../src/infra/watchlist-note.js';
import { summariseDay, summariseMonth } from '../src/orchestration/bank-summary.js';
import {
  type BankPorts,
  acceptConsent,
  linkBank,
  syncBank,
} from '../src/orchestration/bank-sync.js';
import { writeSpendingNotes } from '../src/orchestration/spending-notes.js';

const USAGE =
  'usage: bank.ts link | authorize <address> | sync | status | transactions | spending | summary | daily | notes';

const fail = (reason: string): never => {
  process.stderr.write(`bank: ${reason}\n`);
  process.exit(1);
};
const print = (value: unknown): void => {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
};

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    from: { type: 'string' },
    to: { type: 'string' },
    match: { type: 'string' },
    month: { type: 'string' },
  },
});
const [command, address] = positionals;

const ledger = openBankLedger(BANK_LEDGER_PATH);
const now = (): Date => new Date();
const vaultRoot = process.env.RECLAW_VAULT_ROOT ?? DEFAULT_VAULT_ROOT;
const readRules = () => readCategoryNote(vaultRoot);
const readWatchlist = () => readWatchlistNote(vaultRoot);

const connect = async (): Promise<BankPorts> => ({
  ledger,
  now,
  gateway: enableBankingGateway(await loadEnableBankingApp(), { fetch, now }),
});

const printSync = (results: readonly AccountSync[]): void => {
  if (results.length === 0) fail('no linked account to sync');
  const { accounts, complete } = syncReport(results);
  print(accounts);
  if (!complete) process.exitCode = 1;
};

const period = () => {
  const parsed = parsePeriod(values.from, values.to ?? localDate(now(), BANK_TIME_ZONE));
  return parsed.ok ? parsed.value : fail(describePeriodError(parsed.error));
};

/** One entry per command in USAGE. */
const COMMANDS = new Map<string | undefined, () => void | Promise<void>>([
  [
    'link',
    async () => {
      const link = await linkBank(await connect(), JYSKE_BANK, randomUUID());
      print(link.ok ? { approveAt: link.value } : fail(describeBankError(link.error)));
    },
  ],
  [
    'authorize',
    async () => {
      const ports = await connect();
      const accepted = await acceptConsent(ports, address ?? fail(USAGE));
      if (!accepted.ok) fail(describeLinkError(accepted.error));
      // Now, not at the next scheduled run: full history may last only an hour.
      printSync(await syncBank(ports, 'all'));
    },
  ],
  [
    'sync',
    async () => {
      printSync(await syncBank(await connect(), 'all'));
    },
  ],
  [
    'status',
    () => {
      print({
        consents: ledger.consents().map(({ bankName, validUntil }) => ({ bankName, validUntil })),
        accounts: ledger.accounts().map((account) => {
          const latest = ledger.latestBalances(account.id);
          return {
            account: accountName(account),
            bank: account.bankName,
            covered: account.uid !== null,
            syncedAt: account.history.syncedAt,
            balanceDate: latest?.date ?? null,
            // One line per type, never summed: they are views of the same money.
            balances: (latest?.balances ?? []).map(
              (b) => `${b.type} ${formatAmount(b.hundredths, b.currency)}`,
            ),
          };
        }),
      });
    },
  ],
  [
    'transactions',
    () => {
      const { from, to } = period();
      print(transactionLines(ledger.transactions(from, to), ledger.accounts(), values.match ?? ''));
    },
  ],
  [
    'spending',
    async () => {
      const { from, to } = period();
      const rules = await readRules();
      if (!rules.ok) return fail(describeNoteError(rules.error));
      const payees = spendingByPayee(ledger.transactions(from, to));
      print({
        from,
        to,
        categories: spendingByCategory(payees, rules.value).map((group) => ({
          category: group.category === null ? null : CATEGORY_TITLES[group.category],
          spent: formatAmount(group.hundredths, group.currency),
          count: group.count,
          payees: group.payees.map((line) => ({
            payee: line.payee,
            spent: formatAmount(line.hundredths, line.currency),
            count: line.count,
          })),
        })),
      });
    },
  ],
  [
    'summary',
    async () => {
      const { month } = values;
      const wanted =
        month === undefined ? month : (parseMonth(month) ?? fail('--month is YYYY-MM'));
      const summary = await summariseMonth({ ledger, readRules, now }, wanted);
      process.stdout.write(
        `${summary.ok ? summary.value : fail(describeNoteError(summary.error))}\n`,
      );
    },
  ],
  [
    'daily',
    async () => {
      const day = await summariseDay({ ledger, readRules, readWatchlist, now });
      const message = day.ok ? day.value : fail(describeNoteError(day.error));
      const lines =
        message.kind === 'news'
          ? [message.text]
          : ['No message this morning: the ledger has nothing newly booked.', ...message.behind];
      process.stdout.write(`${lines.join('\n')}\n`);
    },
  ],
  [
    'notes',
    async () => {
      const receipts = openGroceryLedger(GROCERY_LEDGER_PATH);
      const save = saveNotesIn(vaultRoot);
      const written = await writeSpendingNotes({
        ledger,
        receipts,
        readRules,
        readWatchlist,
        save,
        now,
      }).finally(() => receipts.close());
      print({ changed: written.ok ? written.value : fail(written.error) });
    },
  ],
]);

await (COMMANDS.get(command) ?? (() => fail(USAGE)))();
