// The two I/O collaborators of the grocery sync, in the domain's terms.
// Adapters: src/infra/nemlig.ts and src/infra/grocery-ledger.ts.

import type { ListedPurchase, Receipt, Store, StoreError, StoreLogin } from './groceries.js';
import type { Result } from './types.js';

/** A store account that is logged in. It is only read. */
export type StoreGateway = {
  /** Every purchase the account has ever had. */
  readonly purchases: () => Promise<Result<readonly ListedPurchase[], StoreError>>;
  readonly receipt: (purchase: ListedPurchase) => Promise<Result<Receipt, StoreError>>;
  /** The cookies as they are now: the store renews them while it is read. */
  readonly cookies: () => string;
};

export type GroceryLedger = {
  readonly login: (store: Store) => StoreLogin;
  readonly saveLogin: (store: Store, cookies: string) => void;
  /** Forget the cookies of a login the store no longer accepts. */
  readonly endLogin: (store: Store, now: Date) => void;
  readonly receiptIds: (store: Store) => ReadonlySet<string>;
  /** Add the receipt, or replace what was stored of it. */
  readonly saveReceipt: (receipt: Receipt) => void;
  /** Both dates included, oldest first. */
  readonly receipts: (from: string, to: string) => readonly Receipt[];
  readonly close: () => void;
};
