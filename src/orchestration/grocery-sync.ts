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
  /** Between two receipts: the first sync reads years of them, and the store is not ours. */
  readonly pause: () => Promise<void>;
};

export type GrocerySync = { readonly added: number; readonly reread: number };

const readStore = async (
  { ledger, connect, now, pause }: GroceryPorts,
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
    await pause();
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

/**
 * Read what is new, and what a refund may have changed. Each receipt is saved when it is read, so a
 * sync that stops half way goes on from there the next time. A receipt that cannot be understood is an
 * error only after the others are read, and is tried again at the next sync.
 */
export const syncStore = async (
  ports: GroceryPorts,
  store: Store,
): Promise<Result<GrocerySync, StoreError>> => {
  const release = ports.ledger.claimSync();
  if (release === null) return err({ kind: 'busy' });
  try {
    return await readStore(ports, store);
  } finally {
    release();
  }
};

/**
 * The daily run over every store that is logged in. An ended login is reported once and is silent
 * from then on: only the user can mend it. Any other failure throws, for a retry, unless there is an
 * ended login to report: the retry would not know of it.
 */
export const runScheduledGrocerySync = async (ports: GroceryPorts): Promise<ScriptOutcome> => {
  const failures: { readonly text: string; readonly ended: boolean }[] = [];
  for (const store of ALL_STORES) {
    if (ports.ledger.login(store).kind !== 'active') continue;
    const synced = await syncStore(ports, store);
    if (synced.ok) continue;
    const { error } = synced;
    failures.push({ text: describeStoreError(store, error), ended: error.kind === 'login-ended' });
  }
  if (failures.length === 0) return { kind: 'silent' };
  const text = failures.map((failure) => failure.text).join('\n');
  if (!failures.some(({ ended }) => ended)) throw new Error(text);
  return { kind: 'message', text: `🛒 ${text}` };
};
