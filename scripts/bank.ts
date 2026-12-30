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
 * Prints JSON; amounts are text with their currency. Exit 1 with the reason on stderr.
 * The words on an incoming payment are withheld: its sender wrote them (ADR 0020).
 */

import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import {
  type AccountSync,
  JYSKE_BANK,
  describeBankError,
  formatAmount,
  isOwnTransfer,
  spendingByPayee,
  transactionLabel,
} from '../src/core/bank.js';
import { localDate } from '../src/core/clock.js';
import { BANK_LEDGER_PATH, openBankLedger } from '../src/infra/bank-ledger.js';
import { enableBankingGateway, loadEnableBankingApp } from '../src/infra/enable-banking.js';
import {
  BANK_TIME_ZONE,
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
    results.map((r) => (r.kind === 'synced' ? r : { ...r, error: describeBankError(r.error) })),
  );
  if (results.some((r) => r.kind === 'failed')) process.exitCode = 1;
};

const period = (): { readonly from: string; readonly to: string } => {
  const from = values.from ?? fail('--from YYYY-MM-DD is required');
  const to = values.to ?? localDate(now(), BANK_TIME_ZONE);
  const areDays = [from, to].every((value) => /^\d{4}-\d{2}-\d{2}$/.test(value));
  return areDays ? { from, to } : fail('dates are YYYY-MM-DD');
};

const ownNumbers = (): ReadonlySet<string> =>
  new Set(ledger.accounts().flatMap((account) => account.number ?? []));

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
      if (!accepted.ok) fail(accepted.error);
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
            label: account.label,
            bank: account.bankName,
            covered: account.uid !== null,
            syncedAt: account.syncedAt,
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
      const labels = new Map(ledger.accounts().map((account) => [account.id, account.label]));
      const own = ownNumbers();
      const wanted = (values.match ?? '').toLowerCase();
      print(
        ledger
          .transactions(from, to)
          .map((t) => ({
            date: t.date,
            amount: formatAmount(t.hundredths, t.currency),
            what: transactionLabel(t),
            account: labels.get(t.accountId),
            mcc: t.mcc,
            pending: t.state === 'pending',
            ownTransfer: isOwnTransfer(t, own),
          }))
          .filter((t) => t.what.toLowerCase().includes(wanted)),
      );
    },
  ],
  [
    'spending',
    () => {
      const { from, to } = period();
      print({
        from,
        to,
        payees: spendingByPayee(ledger.transactions(from, to), ownNumbers()).map((line) => ({
          payee: line.label,
          spent: formatAmount(line.hundredths, line.currency),
          count: line.count,
        })),
      });
    },
  ],
]);

await (COMMANDS.get(command) ?? (() => fail(USAGE)))();
