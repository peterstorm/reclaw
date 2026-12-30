// The two I/O collaborators of the bank sync, in the domain's terms.
// Adapters: src/infra/enable-banking.ts and src/infra/bank-ledger.ts.

import type {
  Balance,
  Bank,
  BankError,
  BankTransaction,
  Consent,
  FetchWindow,
  ReadTransactions,
} from './bank.js';
import type { Result } from './types.js';

export type BankGateway = {
  /** The address where the user approves with MitID. */
  readonly startAuthorization: (
    bank: Bank,
    state: string,
    validUntil: Date,
  ) => Promise<Result<string, BankError>>;
  /** Exchange the code from the callback for a consent. A code works once. */
  readonly openConsent: (code: string) => Promise<Result<Consent, BankError>>;
  readonly balances: (uid: string) => Promise<Result<readonly Balance[], BankError>>;
  /** Every page of the window, each row still unread. */
  readonly transactions: (
    uid: string,
    window: FetchWindow,
  ) => Promise<Result<readonly unknown[], BankError>>;
};

export type LedgerAccount = {
  readonly id: string;
  /** Null when the current consent does not cover the account. */
  readonly uid: string | null;
  readonly bankName: string;
  readonly label: string;
  readonly number: string | null;
  readonly historyDue: boolean;
  readonly syncedAt: Date | null;
};

type Fetched = {
  readonly read: ReadTransactions;
  readonly balances: readonly Balance[];
  /** The local date the balances were read on. */
  readonly today: string;
};

export type BankLedger = {
  readonly rememberAuthorization: (state: string, now: Date) => void;
  readonly knowsAuthorization: (state: string) => boolean;
  /** Replace the bank's consent, forget its authorization, and mark each account's history as due. */
  readonly saveConsent: (consent: Consent, state: string) => void;
  readonly consents: () => readonly Omit<Consent, 'accounts'>[];
  readonly accounts: () => readonly LedgerAccount[];
  /** Keep a full-history answer as it came: it may not be available a second time. */
  readonly keepHistory: (accountId: string, rows: readonly unknown[], now: Date) => void;
  /**
   * Store one complete fetch: booked rows are added or refreshed and never removed, pending rows
   * are replaced. Returns how many booked transactions were new.
   */
  readonly saveSync: (accountId: string, fetched: Fetched, now: Date) => number;
  /** Both dates included, oldest first. */
  readonly transactions: (
    from: string,
    to: string,
  ) => readonly (BankTransaction & { readonly accountId: string })[];
  /** The newest stored balances of an account and their date. */
  readonly latestBalances: (
    accountId: string,
  ) => { readonly date: string; readonly balances: readonly Balance[] } | null;
};
