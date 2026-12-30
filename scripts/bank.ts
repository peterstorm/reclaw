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
 *
 * Prints JSON; amounts are text with their currency. Exit 1 with the reason on stderr, or, when an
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
  transactionLines,
} from '../src/core/bank.js';
import { localDate } from '../src/core/clock.js';
import { BANK_LEDGER_PATH, openBankLedger } from '../src/infra/bank-ledger.js';
import { enableBankingGateway, loadEnableBankingApp } from '../src/infra/enable-banking.js';
import {
  type BankPorts,
  acceptConsent,
  linkBank,
  syncBank,
} from '../src/orchestration/bank-sync.js';

const USAGE = 'usage: bank.ts link | authorize <address> | sync | status | transactions | spending';

const fail = (reason: string): never => {
  process.stderr.write(`bank: ${reason}\n`);
  process.exit(1);
};
const print = (value: unknown): void => {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
};

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { from: { type: 'string' }, to: { type: 'string' }, match: { type: 'string' } },
});
const [command, address] = positionals;

const ledger = openBankLedger(BANK_LEDGER_PATH);
const now = (): Date => new Date();

const connect = async (): Promise<BankPorts> => ({
  ledger,
  now,
  gateway: enableBankingGateway(await loadEnableBankingApp(), { fetch, now }),
});

const printSync = (results: readonly AccountSync[]): void => {
  if (results.length === 0) fail('no linked account to sync');
  print(
    results.map((r) => (r.kind === 'failed' ? { ...r, error: describeBankError(r.error) } : r)),
  );
  const complete = results.every((r) => r.kind !== 'failed');
  const anyRead = results.some((r) => r.kind === 'synced');
  if (!complete || !anyRead) process.exitCode = 1;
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
    () => {
      const { from, to } = period();
      print({
        from,
        to,
        payees: spendingByPayee(ledger.transactions(from, to)).map((line) => ({
          payee: line.payee,
          spent: formatAmount(line.hundredths, line.currency),
          count: line.count,
        })),
      });
    },
  ],
]);

await (COMMANDS.get(command) ?? (() => fail(USAGE)))();
