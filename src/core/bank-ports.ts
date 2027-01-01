// The two I/O collaborators of the bank sync, in the domain's terms.
// Adapters: src/infra/enable-banking.ts and src/infra/bank-ledger.ts.

import type {
  AccountHistory,
  Balance,
  Bank,
  BankError,
  Consent,
  DatedBalances,
  FetchWindow,
  ReadTransactions,
  StoredTransaction,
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
  readonly history: AccountHistory;
};

type Fetched = {
  readonly read: ReadTransactions;
  /** The local date of the read. */
  readonly today: string;
};

/** What the bank said an account held on the day of a read. */
export type AccountBalances = DatedBalances & { readonly accountId: string };

export type BankLedger = {
  readonly rememberAuthorization: (state: string, now: Date) => void;
  readonly knowsAuthorization: (state: string) => boolean;
  /**
   * Replace the bank's consent, forget its authorization, and mark each account's history as due.
   * An account the consent leaves out keeps its booked rows; its pending ones would never end.
   */
  readonly saveConsent: (consent: Consent, state: string) => void;
  readonly consents: () => readonly Omit<Consent, 'accounts'>[];
  readonly accounts: () => readonly LedgerAccount[];
  /** Keep a full-history answer as it came: it may not be available a second time. */
  readonly keepHistory: (accountId: string, rows: readonly unknown[], now: Date) => void;
  /**
   * Add the booked rows of a history answer at once, so that a later request that fails cannot lose
   * them. The account stays due: only `saveSync` completes a sync. Returns how many were new.
   */
  readonly saveHistory: (accountId: string, fetched: Fetched, now: Date) => number;
  /**
   * Complete a sync with its dated read: booked rows are added or refreshed and never removed,
   * pending rows are replaced. Returns how many booked transactions were new.
   */
  readonly saveSync: (
    accountId: string,
    fetched: Fetched & {
      readonly balances: readonly Balance[];
      /** What its new rows are first seen at. */
      readonly seenAt: Date;
    },
    now: Date,
  ) => number;
  /** Why rows read on this day are missing. Kept, so that a retry can repeat the warning. */
  readonly unreadable: (accountId: string, today: string) => readonly string[];
  /** Both dates included, oldest first. */
  readonly transactions: (from: string, to: string) => readonly StoredTransaction[];
  /** The newest stored balances of an account and their date. */
  readonly latestBalances: (accountId: string) => DatedBalances | null;
  /** Those of every read day and account, oldest first. */
  readonly balances: () => readonly AccountBalances[];
  readonly close: () => void;
};

/** The I/O collaborators needed by a bank sync or linking operation. */
export type BankPorts = {
  readonly gateway: BankGateway;
  readonly ledger: BankLedger;
  readonly now: () => Date;
};
