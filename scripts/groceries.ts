#!/usr/bin/env bun
/**
 * groceries (I/O shell): log in to a store account, sync it, and say what was bought.
 *
 *   bun scripts/groceries.ts login nemlig     asks for email and password; run it yourself, in a terminal
 *   bun scripts/groceries.ts login netto      gives an address to log in at; also in a terminal
 *   bun scripts/groceries.ts sync <store>     fetch new receipts now
 *   bun scripts/groceries.ts status           login and receipts per store
 *   bun scripts/groceries.ts receipts --from YYYY-MM-DD [--to YYYY-MM-DD]
 *   bun scripts/groceries.ts products --from YYYY-MM-DD [--to YYYY-MM-DD]   per shelf and product
 *
 * Prints JSON; amounts are text with their currency. Exit 1 with the reason on stderr.
 * A password is used for the login and stored nowhere. Never send it through Telegram.
 */

import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import {
  BANK_TIME_ZONE,
  describePeriodError,
  formatAmount,
  parsePeriod,
} from '../src/core/bank.js';
import { localDate } from '../src/core/clock.js';
import {
  ALL_STORES,
  STORES,
  type Store,
  type StoreError,
  describeStoreError,
  feesOf,
  parseStore,
  productsBought,
} from '../src/core/groceries.js';
import type { Result } from '../src/core/types.js';
import { GROCERY_LEDGER_PATH, openGroceryLedger } from '../src/infra/grocery-ledger.js';
import { logInToNemlig } from '../src/infra/nemlig.js';
import { startNettoLogin } from '../src/infra/netto.js';
import { storePause } from '../src/infra/store-request.js';
import { connectStore } from '../src/infra/stores.js';
import { syncStore } from '../src/orchestration/grocery-sync.js';

const USAGE = `usage: groceries.ts login <store> | sync <store> | status | receipts | products (stores: ${ALL_STORES.join(', ')})`;

const fail = (reason: string): never => {
  process.stderr.write(`groceries: ${reason}\n`);
  process.exit(1);
};
const print = (value: unknown): void => {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
};
const kroner = (hundredths: number): string => formatAmount(hundredths, 'DKK');

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { from: { type: 'string' }, to: { type: 'string' } },
});
const [command, storeName] = positionals;

const ledger = openGroceryLedger(GROCERY_LEDGER_PATH);
const now = (): Date => new Date();
const store = (): Store => parseStore(storeName) ?? fail(USAGE);

const receipts = () => {
  const period = parsePeriod(values.from, values.to ?? localDate(now(), BANK_TIME_ZONE));
  if (!period.ok) return fail(describePeriodError(period.error));
  return ledger.receipts(period.value.from, period.value.to);
};

/** Ask in the terminal. A hidden answer is not shown while it is typed. */
const ask = async (question: string, hidden = false): Promise<string> => {
  process.stdout.write(question);
  const nowhere = new Writable({ write: (_chunk, _encoding, done) => done() });
  const output = hidden ? nowhere : process.stdout;
  const terminal = createInterface({ input: process.stdin, output, terminal: true });
  const answer = await terminal.question('');
  terminal.close();
  if (hidden) process.stdout.write('\n');
  return answer;
};

const sync = async (from: Store): Promise<void> => {
  const ports = { ledger, now, connect: connectStore, pause: storePause };
  const synced = await syncStore(ports, from);
  print(synced.ok ? synced.value : fail(describeStoreError(from, synced.error)));
};

/** How each store lets the user in. Gives the session to keep. */
const LOG_IN: Readonly<Record<Store, (email: string) => Promise<Result<string, StoreError>>>> = {
  nemlig: async (email) =>
    logInToNemlig(fetch, {
      email,
      password: await ask('Password (not shown, not stored): ', true),
    }),
  netto: async (email) => {
    const login = startNettoLogin(fetch, email);
    process.stdout.write(`
1. Open this address in a browser and log in to Netto+:

${login.url}

2. The browser then ends on a page that does not load (http://localhost/#…). Copy its whole
   address and paste it here at once: the code in it is good for a short time.

`);
    return login.finish(await ask('Address: '));
  },
};

/** One entry per command in USAGE. */
const COMMANDS = new Map<string | undefined, () => void | Promise<void>>([
  [
    'login',
    async () => {
      const to = store();
      if (!process.stdin.isTTY) fail('log in yourself, in a terminal, and not through chat');
      const email = (await ask(`Email at ${STORES[to]}: `)).trim();
      const session = await LOG_IN[to](email);
      if (!session.ok) return fail(describeStoreError(to, session.error));
      ledger.saveLogin(to, session.value);
      process.stdout.write('Logged in. Reading your receipts, about one a second…\n');
      await sync(to);
    },
  ],
  ['sync', () => sync(store())],
  [
    'status',
    () => {
      const all = ledger.receipts('1970-01-01', '9999-12-31');
      print(
        ALL_STORES.map((of) => {
          const login = ledger.login(of);
          const own = all.filter((receipt) => receipt.store === of);
          return {
            store: STORES[of],
            login: login.kind === 'ended' ? `ended ${login.at}` : login.kind,
            receipts: own.length,
            first: own[0]?.date ?? null,
            last: own.at(-1)?.date ?? null,
          };
        }),
      );
    },
  ],
  [
    'receipts',
    () => {
      print(
        receipts().map((receipt) => ({
          store: STORES[receipt.store],
          date: receipt.date,
          paid: kroner(receipt.hundredths),
          products: receipt.lines.length,
          fees: kroner(feesOf(receipt)),
        })),
      );
    },
  ],
  [
    'products',
    () => {
      print(
        productsBought(receipts()).map(({ group, hundredths, products }) => ({
          group,
          spent: kroner(hundredths),
          products: products.map(({ hundredths: spent, ...product }) => ({
            ...product,
            spent: kroner(spent),
          })),
        })),
      );
    },
  ],
]);

await (COMMANDS.get(command) ?? (() => fail(USAGE)))();
