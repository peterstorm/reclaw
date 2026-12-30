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
 *
 * Env: RECLAW_VAULT_ROOT overrides the vault that has the category note (default ~/dev/notes/remotevault).
 * Prints JSON, except `summary`; amounts are text with their currency. Exit 1 with the reason on stderr, or, when an
 * account could not be synced, in the printed result.
 * The words on an incoming payment are withheld: its sender wrote them (ADR 0020).
 */

import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import {
  type AccountSync,
  BANK_TIME_ZONE,
  JYSKE_BANK,
  type PeriodError,
  accountName,
  describeBankError,
  describeLinkError,
  formatAmount,
  parsePeriod,
  spendingByPayee,
  syncReport,
  transactionLines,
} from '../src/core/bank.js';
import { localDate } from '../src/core/clock.js';
import { CATEGORY_TITLES, describeNoteError } from '../src/core/spending-categories.js';
import { parseMonth, spendingByCategory } from '../src/core/spending-summary.js';
import { BANK_LEDGER_PATH, openBankLedger } from '../src/infra/bank-ledger.js';
import { readCategoryNote } from '../src/infra/category-note.js';
import { enableBankingGateway, loadEnableBankingApp } from '../src/infra/enable-banking.js';
import { DEFAULT_VAULT_ROOT } from '../src/infra/learning-vault.js';
import { summariseMonth } from '../src/orchestration/bank-summary.js';
import {
  type BankPorts,
  acceptConsent,
  linkBank,
  syncBank,
} from '../src/orchestration/bank-sync.js';

const USAGE =
  'usage: bank.ts link | authorize <address> | sync | status | transactions | spending | summary';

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
const readRules = () => readCategoryNote(process.env.RECLAW_VAULT_ROOT ?? DEFAULT_VAULT_ROOT);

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

const PERIOD_PROBLEM: Record<PeriodError, string> = {
  'no-start': '--from YYYY-MM-DD is required',
  'not-a-day': 'dates are YYYY-MM-DD, and the day must exist',
  reversed: '--from is after --to (without --to, the period ends today)',
};

const period = () => {
  const parsed = parsePeriod(values.from, values.to ?? localDate(now(), BANK_TIME_ZONE));
  return parsed.ok ? parsed.value : fail(PERIOD_PROBLEM[parsed.error]);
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
]);

await (COMMANDS.get(command) ?? (() => fail(USAGE)))();
