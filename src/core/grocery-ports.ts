// The two I/O collaborators of the grocery sync, in the domain's terms.
// Adapters: src/infra/{nemlig,netto,coop}.ts and src/infra/grocery-ledger.ts.

import type { ListedPurchase, Receipt, Store, StoreError, StoreLogin } from './groceries.js';
import type { IsoDate } from './iso-date.js';
import type { Result } from './types.js';

/** A store account that is logged in. It is only read. */
export type StoreGateway = {
  /** Every purchase that the store's list still holds. */
  readonly purchases: () => Promise<Result<readonly ListedPurchase[], StoreError>>;
  /** The lines of a purchase that `purchases` gave. */
  readonly receipt: (purchase: ListedPurchase) => Promise<Result<Receipt, StoreError>>;
};

/**
 * Open a store account with the session of its login. A store replaces the session while it is read:
 * `renewed` gets each new one at once, since the old one may be worthless from then on.
 */
export type ConnectStore = (
  store: Store,
  session: string,
  renewed: (session: string) => void,
) => StoreGateway;

export type GroceryLedger = {
  readonly login: (store: Store) => StoreLogin;
  readonly saveLogin: (store: Store, session: string) => void;
  /** Forget the session of a login the store no longer accepts. */
  readonly endLogin: (store: Store, now: Date) => void;
  /**
   * Take the one place for a sync or a login, across processes; null when it is taken. Call the result to give
   * it back. It is also free again when the process dies.
   */
  readonly claimSync: () => (() => void) | null;
  readonly receiptIds: (store: Store) => ReadonlySet<string>;
  /** Add the receipt, or replace what was stored of it. */
  readonly saveReceipt: (receipt: Receipt) => void;
  /** Those of a period, both dates included, or all. Oldest first. */
  readonly receipts: (period?: {
    readonly from: IsoDate;
    readonly to: IsoDate;
  }) => readonly Receipt[];
  readonly close: () => void;
};
