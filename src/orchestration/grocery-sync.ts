// Read the purchases of a store account into the grocery ledger.

import { BANK_TIME_ZONE } from '../core/bank.js';
import { localDate } from '../core/clock.js';
import {
  ALL_STORES,
  type Store,
  type StoreError,
  describeStoreError,
  purchasesToRead,
} from '../core/groceries.js';
import type { ConnectStore, GroceryLedger } from '../core/grocery-ports.js';
import type { ScriptOutcome } from '../core/script-skill.js';
import { type Result, err, ok } from '../core/types.js';

export type GroceryPorts = {
  readonly ledger: GroceryLedger;
  readonly connect: ConnectStore;
  readonly now: () => Date;
};

export type GrocerySync = { readonly added: number; readonly reread: number };

const readStore = async (
  { ledger, connect, now }: GroceryPorts,
  store: Store,
): Promise<Result<GrocerySync, StoreError>> => {
  const login = ledger.login(store);
  if (login.kind !== 'active') return err({ kind: 'login-ended' });
  const gateway = connect(store, login.session, (session) => ledger.saveLogin(store, session));
  const failed = (error: StoreError) => {
    if (error.kind === 'login-ended') ledger.endLogin(store, now());
    return err(error);
  };

  const listed = await gateway.purchases();
  if (!listed.ok) return failed(listed.error);
  const stored = ledger.receiptIds(store);
  const wanted = purchasesToRead(store, listed.value, stored, localDate(now(), BANK_TIME_ZONE));
  let unreadable: StoreError | null = null;
  for (const purchase of wanted) {
    const receipt = await gateway.receipt(purchase);
    if (receipt.ok) ledger.saveReceipt(receipt.value);
    // One odd receipt must not keep the others out.
    else if (receipt.error.kind === 'unreadable') unreadable ??= receipt.error;
    else return failed(receipt.error);
  }
  if (unreadable !== null) return err(unreadable);
  const reread = wanted.filter(({ id }) => stored.has(id)).length;
  return ok({ added: wanted.length - reread, reread });
};

/** One at a time, across processes: a second one would use up or overwrite the same session. */
const alone = async <T>(
  { ledger }: GroceryPorts,
  work: () => Promise<Result<T, StoreError>>,
): Promise<Result<T, StoreError>> => {
  const release = ledger.claimSync();
  if (release === null) return err({ kind: 'busy' });
  try {
    return await work();
  } finally {
    release();
  }
};

/**
 * Read what is new, and what a refund may have changed. Each receipt is saved when it is read, so a
 * sync that stops half way goes on from there the next time. A receipt that cannot be understood is an
 * error only after the others are read, and is tried again at the next sync.
 */
export const syncStore = (
  ports: GroceryPorts,
  store: Store,
): Promise<Result<GrocerySync, StoreError>> => alone(ports, () => readStore(ports, store));

/** Let the user in with `logIn`, which gives the session, and read the store with it. */
export const logInAndSync = (
  ports: GroceryPorts,
  store: Store,
  logIn: () => Promise<Result<string, StoreError>>,
): Promise<Result<GrocerySync, StoreError>> =>
  alone(ports, async () => {
    const session = await logIn();
    if (!session.ok) return session;
    ports.ledger.saveLogin(store, session.value);
    return readStore(ports, store);
  });

/**
 * The daily run over every store that is logged in. An ended login is reported on the day it ended
 * and not again: only the user can mend it. That day comes from the ledger, so a retry repeats the
 * report of a run that did not get to send it. Any other failure throws, for a retry, unless there is
 * an ended login to report.
 */
export const runScheduledGrocerySync = async (ports: GroceryPorts): Promise<ScriptOutcome> => {
  const { ledger, now } = ports;
  const failures: string[] = [];
  for (const store of ALL_STORES) {
    if (ledger.login(store).kind !== 'active') continue;
    const synced = await syncStore(ports, store);
    if (synced.ok || synced.error.kind === 'login-ended') continue;
    failures.push(describeStoreError(store, synced.error));
  }
  const today = localDate(now(), BANK_TIME_ZONE);
  const ended = ALL_STORES.filter((store) => {
    const login = ledger.login(store);
    return login.kind === 'ended' && localDate(new Date(login.at), BANK_TIME_ZONE) === today;
  }).map((store) => describeStoreError(store, { kind: 'login-ended' }));
  if (ended.length > 0)
    return { kind: 'message', text: `🛒 ${[...ended, ...failures].join('\n')}` };
  if (failures.length > 0) throw new Error(failures.join('\n'));
  return { kind: 'silent' };
};
