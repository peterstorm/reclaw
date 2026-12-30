// Read the purchases of a store account into the grocery ledger.

import { BANK_TIME_ZONE } from '../core/bank.js';
import { localDate } from '../core/clock.js';
import {
  type Store,
  type StoreError,
  describeStoreError,
  purchasesToRead,
} from '../core/groceries.js';
import type { GroceryLedger, StoreGateway } from '../core/grocery-ports.js';
import type { ScriptOutcome } from '../core/script-skill.js';
import { type Result, err, ok } from '../core/types.js';

export type GroceryPorts = {
  readonly ledger: GroceryLedger;
  /** The store's account, opened with the cookies of a login. */
  readonly connect: (store: Store, cookies: string) => StoreGateway;
  readonly now: () => Date;
  /** Between two receipts: the first sync reads years of them, and the store is not ours. */
  readonly pause: () => Promise<void>;
};

export type GrocerySync = { readonly added: number; readonly reread: number };

/**
 * Read what is new, and what a refund may have changed. Each receipt is saved when it is read, so a
 * sync that stops half way goes on from there the next time.
 */
export const syncStore = async (
  { ledger, connect, now, pause }: GroceryPorts,
  store: Store,
): Promise<Result<GrocerySync, StoreError>> => {
  const login = ledger.login(store);
  if (login.kind !== 'active') return err({ kind: 'login-ended' });
  const gateway = connect(store, login.cookies);
  const failed = (error: StoreError) => {
    if (error.kind === 'login-ended') ledger.endLogin(store, now());
    return err(error);
  };

  const listed = await gateway.purchases();
  if (!listed.ok) return failed(listed.error);
  const stored = ledger.receiptIds(store);
  const wanted = purchasesToRead(listed.value, stored, localDate(now(), BANK_TIME_ZONE));
  for (const purchase of wanted) {
    await pause();
    const receipt = await gateway.receipt(purchase);
    if (!receipt.ok) return failed(receipt.error);
    ledger.saveReceipt(receipt.value);
  }
  ledger.saveLogin(store, gateway.cookies());
  const reread = wanted.filter(({ id }) => stored.has(id)).length;
  return ok({ added: wanted.length - reread, reread });
};

/**
 * The daily run. Silent without a login, so an ended one is reported once: only the user can mend
 * it. Any other failure throws, for a retry.
 */
export const runScheduledGrocerySync = async (
  ports: GroceryPorts,
  store: Store,
): Promise<ScriptOutcome> => {
  if (ports.ledger.login(store).kind !== 'active') return { kind: 'silent' };
  const synced = await syncStore(ports, store);
  if (synced.ok) return { kind: 'silent' };
  const text = describeStoreError(store, synced.error);
  if (synced.error.kind !== 'login-ended') throw new Error(text);
  return { kind: 'message', text: `🛒 ${text}` };
};
