#!/usr/bin/env bun
/**
 * groceries (I/O shell): log in to a store account, sync it, say what was bought, and what it costs today.
 *
 *   bun scripts/groceries.ts login nemlig     asks for email and password; run it yourself, in a terminal
 *   bun scripts/groceries.ts login netto      gives an address to log in at; also in a terminal
 *   bun scripts/groceries.ts login coop       the same, in three steps, with MitID
 *   bun scripts/groceries.ts sync <store>     fetch new receipts now
 *   bun scripts/groceries.ts status           login and receipts per store
 *   bun scripts/groceries.ts receipts --from YYYY-MM-DD [--to YYYY-MM-DD]
 *   bun scripts/groceries.ts products --from YYYY-MM-DD [--to YYYY-MM-DD]   per shelf and product
 *   bun scripts/groceries.ts watchlist        the followed products: usual price, pace, and what is not listed yet
 *   bun scripts/groceries.ts prices           what they cost today, per shop
 *   bun scripts/groceries.ts week             the message that food-week.yaml sends on Sunday
 *   bun scripts/groceries.ts find <text>      products at Prej by name or barcode, for a "- Prej:" line
 *
 * `prices`, `week` and `find` each use one of the 200 requests a week that Prej gives.
 *
 * Prints JSON; amounts are text with their currency. `week` prints the message. Exit 1 with the reason on stderr.
 * A password is used for the login and stored nowhere. Never send it through Telegram.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { match } from 'ts-pattern';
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
import { type Watchlist, describeWatchlistError } from '../src/core/grocery-watchlist.js';
import { suggestions, supplies } from '../src/core/household-supply.js';
import { SHOPS, describePriceError, priceEach } from '../src/core/shop-prices.js';
import { type Result, ok } from '../src/core/types.js';
import { BANK_LEDGER_PATH, openBankLedger } from '../src/infra/bank-ledger.js';
import { readCategoryNote } from '../src/infra/category-note.js';
import { type CoopLoginStep, startCoopLogin } from '../src/infra/coop.js';
import { GROCERY_LEDGER_PATH, openGroceryLedger } from '../src/infra/grocery-ledger.js';
import { DEFAULT_VAULT_ROOT, readIfExists } from '../src/infra/learning-vault.js';
import { logInToNemlig } from '../src/infra/nemlig.js';
import { startNettoLogin } from '../src/infra/netto.js';
import { prejPrices } from '../src/infra/prej.js';
import { connectStore } from '../src/infra/stores.js';
import { readWatchlistNote } from '../src/infra/watchlist-note.js';
import { productsToday, summariseFoodWeek } from '../src/orchestration/food-shopping.js';
import { type GrocerySync, logInAndSync, syncStore } from '../src/orchestration/grocery-sync.js';

const USAGE = `usage: groceries.ts login <store> | sync <store> | status | receipts | products | watchlist | prices | week | find <text> (stores: ${ALL_STORES.join(', ')})`;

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
const [command, ...words] = positionals;
const [storeName] = words;

const ledger = openGroceryLedger(GROCERY_LEDGER_PATH);
const now = (): Date => new Date();
const store = (): Store => parseStore(storeName) ?? fail(USAGE);

const receipts = () => {
  const period = parsePeriod(values.from, values.to ?? localDate(now(), BANK_TIME_ZONE));
  if (!period.ok) return fail(describePeriodError(period.error));
  return ledger.receipts(period.value);
};

const readWatchlist = () => readWatchlistNote(DEFAULT_VAULT_ROOT);
const watchlist = async (): Promise<Watchlist> => {
  const note = await readWatchlist();
  return note.ok ? note.value : fail(describeWatchlistError(note.error));
};

/** The service has the key in its environment; a shell reads the file it comes from. */
const priceService = async () => {
  const file = join(homedir(), '.config/reclaw/prej-api-key');
  const key = process.env.PREJ_API_KEY ?? (await readIfExists(file))?.trim();
  return prejPrices(fetch, key);
};

/** Ask in the terminal. A hidden answer is not shown while it is typed. */
const ask = async (question: string, hidden = false): Promise<string> => {
  process.stdout.write(question);
  const nowhere = new Writable({ write: (_chunk, _encoding, done) => done() });
  const output = hidden ? nowhere : process.stdout;
  const terminal = createInterface({ input: process.stdin, output, terminal: true });
  // Without this, Ctrl-C ends in a page of stack trace.
  terminal.on('SIGINT', () => process.exit(130));
  const answer = await terminal.question('');
  terminal.close();
  if (hidden) process.stdout.write('\n');
  return answer;
};

const ports = { ledger, now, connect: connectStore };
const printSync = (from: Store, synced: Result<GrocerySync, StoreError>): void =>
  print(synced.ok ? synced.value : fail(describeStoreError(from, synced.error)));

const say = (text: string): void => {
  process.stdout.write(`\n${text}\n\n`);
};
const askEmail = async (at: Store): Promise<string> =>
  (await ask(`Email at ${STORES[at]}: `)).trim();

const nextCoopPage = (step: Exclude<CoopLoginStep, { readonly kind: 'done' }>): string =>
  match(step)
    .with(
      { kind: 'approve' },
      (
        page,
      ) => `2. Open this address in the same window and approve in MitID. It ends on a page that wants to
   open the Coop app. Copy the address of that page and paste it here.

${page.url}`,
    )
    .with(
      { kind: 'finish' },
      (page) => `3. Open this address in the same window. It ends on a page that does not load
   (https://mobile-app/…). Copy its whole address and paste it here at once.

${page.url}`,
    )
    .with(
      { kind: 'unusable' },
      ({ reason }) =>
        `That address cannot be used: ${reason}.\nPaste the right one, or stop with Ctrl-C and start again.`,
    )
    .exhaustive();

/** How each store lets the user in. Gives the session to keep. */
const LOG_IN: Readonly<Record<Store, () => Promise<Result<string, StoreError>>>> = {
  nemlig: async () =>
    logInToNemlig(fetch, {
      email: await askEmail('nemlig'),
      password: await ask('Password (not shown, not stored): ', true),
    }),
  netto: async () => {
    const login = startNettoLogin(fetch, await askEmail('netto'));
    say(`1. Open this address in a browser and log in to Netto+:

${login.url}

2. The browser then ends on a page that does not load (http://localhost/#…). Copy its whole
   address and paste it here at once: the code in it is good for a short time.`);
    return login.finish(await ask('Address: '));
  },
  coop: async () => {
    const login = startCoopLogin(fetch);
    say(`1. Open this address in a new private window of your browser. Log in with your email or phone
   number until the page says "Log ind med MitID". Do not go on from there: copy the address of
   that page and paste it here.

${login.url}`);
    for (;;) {
      const step = await login.follow(await ask('Address: '));
      if (!step.ok) return step;
      if (step.value.kind === 'done') return ok(step.value.session);
      say(nextCoopPage(step.value));
    }
  },
};

/** One entry per command in USAGE. */
const COMMANDS = new Map<string | undefined, () => void | Promise<void>>([
  [
    'login',
    async () => {
      const to = store();
      if (!process.stdin.isTTY) fail('log in yourself, in a terminal, and not through chat');
      const synced = await logInAndSync(ports, to, async () => {
        const session = await LOG_IN[to]();
        if (session.ok) say('Logged in. Reading your receipts, about one a second…');
        return session;
      });
      printSync(to, synced);
    },
  ],
  [
    'sync',
    async () => {
      const from = store();
      printSync(from, await syncStore(ports, from));
    },
  ],
  [
    'status',
    () => {
      const all = ledger.receipts();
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
  [
    'watchlist',
    async () => {
      const list = await watchlist();
      const day = localDate(now(), BANK_TIME_ZONE);
      const bought = new Map(supplies(list, ledger.receipts(), day).map((s) => [s.product, s]));
      print({
        shops: list.shops.map((shop) => SHOPS[shop]),
        weeklyBudget: list.weeklyBudget === null ? null : kroner(list.weeklyBudget),
        weeklyPurchases: list.weeklyPurchases,
        products: list.products.map((product) => {
          const supply = bought.get(product);
          return {
            name: product.name,
            hasPrices: product.priceIds.length > 0,
            times: supply?.times ?? 0,
            lastBought: supply?.lastBought ?? null,
            usuallyPaid: supply === undefined ? null : kroner(supply.usuallyPaid),
            perWeek: supply?.habit?.perWeek.toFixed(1) ?? null,
            runsOut: supply?.habit?.runsOut ?? null,
          };
        }),
        notListed: suggestions(list, ledger.receipts(), day),
      });
    },
  ],
  [
    'prices',
    async () => {
      const service = await priceService();
      const today = await productsToday({ receipts: ledger, service, now }, await watchlist());
      if (!today.ok) return fail(describePriceError(today.error));
      print(
        today.value.map(({ product, supply, prices }) => ({
          name: product.name,
          usuallyPaid: supply === null ? null : kroner(supply.usuallyPaid),
          shops: prices.map((price) => ({
            shop: SHOPS[price.shop],
            price: kroner(price.hundredths),
            each: kroner(priceEach(price)),
            buy: price.multiBuy?.quantity ?? 1,
            until: price.offer?.to ?? null,
          })),
        })),
      );
    },
  ],
  [
    'week',
    async () => {
      const bank = openBankLedger(BANK_LEDGER_PATH);
      const week = await summariseFoodWeek({
        receipts: ledger,
        bank: { ledger: bank, readRules: () => readCategoryNote(DEFAULT_VAULT_ROOT) },
        readWatchlist,
        service: await priceService(),
        now,
      });
      process.stdout.write(`${week.ok ? week.value : fail(week.error)}\n`);
    },
  ],
  [
    'find',
    async () => {
      const text = words.join(' ').trim();
      if (text === '') return fail(USAGE);
      const found = await (await priceService()).find(text);
      print(found.ok ? found.value : fail(describePriceError(found.error)));
    },
  ],
]);

await (COMMANDS.get(command) ?? (() => fail(USAGE)))();
