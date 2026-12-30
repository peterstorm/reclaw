// ─── Bank data (functional core) ──────────────────────────────────────────────
//
// What a bank transaction, a consent and a sync are, and every decision about them. The
// HTTP adapter is src/infra/enable-banking.ts, the SQLite ledger src/infra/bank-ledger.ts,
// and src/orchestration/bank-sync.ts sequences them.
//
// Amounts are integers in hundredths of the currency unit, negative when money leaves the
// account. Dates are `YYYY-MM-DD`.

import { match } from 'ts-pattern';
import { z } from 'zod';
import { localDate } from './clock.js';
import { MS_PER_DAY, MS_PER_HOUR } from './credential-health.js';
import { type IsoDate, isoDateSchema } from './iso-date.js';
import { hash53Hex } from './short-hash.js';
import { type Result, err, ok } from './types.js';

// ─── Banks ────────────────────────────────────────────────────────────────────

/** A bank as Enable Banking names it. */
export type Bank = {
  readonly name: string;
  readonly country: string;
  /** The longest consent the bank accepts, in days (`maximum_consent_validity` in GET /aspsps is in seconds). */
  readonly consentDays: number;
};

/** The bank's own day: what "today" means for a balance and for a sync. */
export const BANK_TIME_ZONE = 'Europe/Copenhagen';

export const JYSKE_BANK: Bank = { name: 'Jyske Bank', country: 'DK', consentDays: 180 };

/** When a consent asked for now should end: an hour inside the bank's limit, so clock skew cannot exceed it. */
export const consentEnd = (bank: Bank, now: Date): Date =>
  new Date(now.getTime() + bank.consentDays * MS_PER_DAY - MS_PER_HOUR);

// ─── Errors ───────────────────────────────────────────────────────────────────

export type BankError =
  /** The bank wants a new MitID approval; retrying cannot help. */
  | { readonly kind: 'consent-ended'; readonly code: string }
  | {
      readonly kind: 'refused';
      readonly status: number;
      readonly code: string;
      readonly message: string;
    }
  | { readonly kind: 'unreachable'; readonly message: string }
  | { readonly kind: 'unreadable'; readonly what: string; readonly issues: readonly string[] };

const CONSENT_ENDED: ReadonlySet<string> = new Set([
  'EXPIRED_SESSION',
  'REVOKED_SESSION',
  'CLOSED_SESSION',
]);

const errorBody = z.object({ message: z.string().nullish(), error: z.string().nullish() });

/** What a non-2xx answer means. The code decides, not the status: a 401 is also a bad signature. */
export const readApiError = (status: number, body: unknown): BankError => {
  const parsed = errorBody.safeParse(body);
  const code = parsed.data?.error ?? 'UNKNOWN';
  return CONSENT_ENDED.has(code)
    ? { kind: 'consent-ended', code }
    : { kind: 'refused', status, code, message: parsed.data?.message ?? 'no message' };
};

export const describeBankError = (error: BankError): string =>
  match(error)
    .with({ kind: 'consent-ended' }, ({ code }) => `the bank access has ended (${code})`)
    .with({ kind: 'refused' }, (e) => `${e.status} ${e.code}: ${e.message}`)
    .with(
      { kind: 'unreachable' },
      ({ message }) => `Enable Banking could not be reached: ${message}`,
    )
    .with(
      { kind: 'unreadable' },
      ({ what, issues }) => `${what} was not in the expected format: ${issues.join('; ')}`,
    )
    .exhaustive();

/** The fields that did not fit, without their values. */
export const issuesOf = (error: z.ZodError): readonly string[] =>
  error.issues.map((issue) => `${issue.path.join('.')} ${issue.code}`);

/** Parse a response body, naming the fields that did not fit. */
export const parseBody = <S extends z.ZodTypeAny>(
  what: string,
  schema: S,
  body: unknown,
): Result<z.output<S>, BankError> => {
  const parsed = schema.safeParse(body);
  return parsed.success
    ? ok(parsed.data)
    : err({ kind: 'unreadable', what, issues: issuesOf(parsed.error) });
};

// ─── Amounts ──────────────────────────────────────────────────────────────────

type AmountError = 'not a decimal number' | 'more than two decimals' | 'too large';

/** `"1234.5"` → 123450. Refuses what hundredths cannot hold exactly. */
export const parseAmount = (raw: string): Result<number, AmountError> => {
  const parts = /^(-?)(\d+)(?:\.(\d+))?$/.exec(raw);
  if (parts === null) return err('not a decimal number');
  const [, sign, whole = '', decimals = ''] = parts;
  const fraction = decimals.replace(/0+$/, '');
  if (fraction.length > 2) return err('more than two decimals');
  const value = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(value)) return err('too large');
  return ok(sign === '-' && value !== 0 ? -value : value);
};

/** 123450, DKK → `1,234.50 DKK`. */
export const formatAmount = (hundredths: number, currency: string): string => {
  const abs = Math.abs(hundredths);
  const whole = Math.floor(abs / 100).toLocaleString('en-US');
  const cents = String(abs % 100).padStart(2, '0');
  return `${hundredths < 0 ? '-' : ''}${whole}.${cents} ${currency}`;
};

const amountSchema = z
  .object({ currency: z.string(), amount: z.string() })
  .transform((raw, ctx) => {
    const amount = parseAmount(raw.amount);
    if (!amount.ok) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: amount.error });
      return z.NEVER;
    }
    // XXX is Enable Banking's "several or unknown currencies": such a number cannot be summed.
    if (!/^[A-Z]{3}$/.test(raw.currency) || raw.currency === 'XXX') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'no single currency' });
      return z.NEVER;
    }
    return { hundredths: amount.value, currency: raw.currency };
  });

// ─── Accounts and consents ────────────────────────────────────────────────────

const accountNumberSchema = z
  .object({
    iban: z.string().nullish(),
    other: z.object({ identification: z.string() }).nullish(),
  })
  .transform((id) => id.iban ?? id.other?.identification ?? null);

/** An account a consent covers. `id` survives a new consent; `uid` works only within this one. */
type GrantedAccount = {
  readonly id: string;
  /** Null when the bank lets nothing be fetched for it (a closed or blocked account). */
  readonly uid: string | null;
  readonly label: string;
  readonly number: string | null;
  readonly currency: string;
};

const grantedAccountSchema = z
  .object({
    identification_hash: z.string().min(1),
    uid: z.string().nullish(),
    account_id: accountNumberSchema.nullish(),
    details: z.string().nullish(),
    product: z.string().nullish(),
    currency: z.string(),
  })
  .transform(
    (raw): GrantedAccount => ({
      id: raw.identification_hash,
      uid: raw.uid ?? null,
      label: raw.details || raw.product || 'Account',
      number: raw.account_id ?? null,
      currency: raw.currency,
    }),
  );

export type Consent = {
  readonly sessionId: string;
  readonly bankName: string;
  readonly validUntil: Date;
  readonly accounts: readonly GrantedAccount[];
};

export const consentSchema = z
  .object({
    session_id: z.string().min(1),
    aspsp: z.object({ name: z.string() }),
    access: z.object({ valid_until: z.string().datetime({ offset: true }) }),
    accounts: z.array(grantedAccountSchema),
  })
  .transform(
    (raw): Consent => ({
      sessionId: raw.session_id,
      bankName: raw.aspsp.name,
      validUntil: new Date(raw.access.valid_until),
      accounts: raw.accounts,
    }),
  );

export const authorizationSchema = z.object({ url: z.string().url() });

// ─── The address the bank sends the browser back to ───────────────────────────

type Callback = { readonly code: string; readonly state: string };

type CallbackError =
  | { readonly kind: 'not-an-address' }
  | { readonly kind: 'not-approved'; readonly reason: string }
  | { readonly kind: 'incomplete-address' };

/** Why a pasted address did not become a consent. */
export type LinkError =
  | CallbackError
  /** Someone else's callback would connect their account here. */
  | { readonly kind: 'unknown-link' }
  | { readonly kind: 'no-accounts' }
  | { readonly kind: 'bank'; readonly error: BankError };

/** Read the address the user copied after approving. */
export const parseCallback = (pasted: string): Result<Callback, CallbackError> => {
  const text = pasted.trim();
  if (!URL.canParse(text)) return err({ kind: 'not-an-address' });
  const params = new URL(text).searchParams;
  const refusal = params.get('error');
  if (refusal !== null) return err({ kind: 'not-approved', reason: refusal });
  const code = params.get('code');
  const state = params.get('state');
  return code && state ? ok({ code, state }) : err({ kind: 'incomplete-address' });
};

export const describeLinkError = (error: LinkError): string =>
  match(error)
    .with({ kind: 'not-an-address' }, () => 'that is not a web address: copy the whole address bar')
    .with({ kind: 'not-approved' }, ({ reason }) => `the approval did not go through: ${reason}`)
    .with(
      { kind: 'incomplete-address' },
      () => 'the address has no code and state: copy the whole address bar',
    )
    .with(
      { kind: 'unknown-link' },
      () => 'this address does not belong to a link made here, or it was already used',
    )
    .with(
      { kind: 'no-accounts' },
      () => 'the bank approved, but no account is linked to the app in the control panel',
    )
    .with({ kind: 'bank' }, (e) => describeBankError(e.error))
    .exhaustive();

// ─── Balances ─────────────────────────────────────────────────────────────────

export type Balance = {
  readonly type: string;
  readonly hundredths: number;
  readonly currency: string;
};

/** What was read for one account on one local day. */
export type DatedBalances = { readonly date: string; readonly balances: readonly Balance[] };

export const balancesSchema = z
  .object({
    balances: z.array(z.object({ balance_type: z.string(), balance_amount: amountSchema })),
  })
  .transform(({ balances }): readonly Balance[] =>
    balances.map((b) => ({ type: b.balance_type, ...b.balance_amount })),
  );

// ─── Transactions ─────────────────────────────────────────────────────────────

export type BankTransaction = {
  /** The same booked transaction has the same key in every fetch and under every consent. */
  readonly key: string;
  readonly state: 'booked' | 'pending';
  readonly date: string;
  readonly hundredths: number;
  readonly currency: string;
  readonly counterparty: string | null;
  readonly text: string;
  readonly mcc: string | null;
};

/** A page keeps its rows unread, so that one odd row cannot lose the others. */
export const transactionPageSchema = z.object({
  transactions: z.array(z.unknown()),
  continuation_key: z.string().nullish(),
});

const day = isoDateSchema.nullish();
const party = z.object({ name: z.string().nullish() }).nullish();

const transactionSchema = z.object({
  entry_reference: z.string().nullish(),
  merchant_category_code: z.string().nullish(),
  transaction_amount: amountSchema,
  credit_debit_indicator: z.enum(['CRDT', 'DBIT']),
  status: z.enum(['BOOK', 'CNCL', 'HOLD', 'OTHR', 'PDNG', 'RJCT', 'SCHD']),
  booking_date: day,
  value_date: day,
  transaction_date: day,
  creditor: party,
  debtor: party,
  remittance_information: z.array(z.string()).nullish(),
});

export type ReadTransactions = {
  readonly transactions: readonly {
    readonly transaction: BankTransaction;
    readonly raw: string;
  }[];
  /** Why each row that was not in the documented format is missing. */
  readonly unreadable: readonly string[];
};

/** Enough to find a bad row again in the bank's answer, without what it says. */
const rowId = (row: unknown): string => {
  const parsed = z.object({ entry_reference: z.string() }).safeParse(row);
  // unread-failure: a row without a reference is named by its content
  return parsed.success ? parsed.data.entry_reference : hash53Hex(JSON.stringify(row));
};

/** What makes a row the same transaction in the next fetch. */
type RowIdentity = { readonly kind: 'reference' | 'content'; readonly value: string };

/** The number stands before the bank's own text, which therefore cannot imitate it. */
const keyOf = ({ kind, value }: RowIdentity, occurrence: number): string => {
  if (kind === 'reference') return `ref:${value}`;
  return occurrence === 1 ? `text:${value}` : `text#${occurrence}:${value}`;
};

type ReadRow = {
  readonly identity: RowIdentity;
  readonly facts: Omit<BankTransaction, 'key'>;
};

/** `null`: a cancelled or rejected row, which moved no money. The error names the fields. */
const readRow = (row: unknown, today: string): Result<ReadRow | null, readonly string[]> => {
  const parsed = transactionSchema.safeParse(row);
  if (!parsed.success) return err(issuesOf(parsed.error));
  const wire = parsed.data;
  if (wire.status === 'CNCL' || wire.status === 'RJCT') return ok(null);

  const outgoing = wire.credit_debit_indicator === 'DBIT';
  const size = Math.abs(wire.transaction_amount.hundredths);
  const state = wire.status === 'BOOK' ? 'booked' : 'pending';
  const known = wire.booking_date ?? wire.value_date ?? wire.transaction_date;
  const date = known ?? (state === 'pending' ? today : null);
  if (date === null) return err(['booked without a date']);

  const hundredths = outgoing && size !== 0 ? -size : size;
  const counterparty = (outgoing ? wire.creditor : wire.debtor)?.name?.trim() || null;
  const text = (wire.remittance_information ?? []).join(' ').replace(/\s+/g, ' ').trim();
  // A bank reference is not promised to be unique on its own; with the date and amount, which a
  // booked transaction never changes, two transactions cannot replace each other.
  const money = `${date}|${hundredths}|${wire.transaction_amount.currency}`;
  return ok({
    identity: wire.entry_reference
      ? { kind: 'reference', value: `${wire.entry_reference}|${money}` }
      : { kind: 'content', value: `${money}|${counterparty ?? ''}|${text}` },
    facts: {
      state,
      date,
      hundredths,
      currency: wire.transaction_amount.currency,
      counterparty,
      text,
      mcc: wire.merchant_category_code ?? null,
    },
  });
};

/**
 * Read one complete fetch. Cancelled and rejected rows moved no money and are left out.
 * Two rows of one state with the same bank reference, date, amount and currency are the same
 * transaction. Without a reference, equal rows are two equal purchases and are numbered; a fetch
 * covers whole days, so the numbers hold.
 */
export const readTransactions = (rows: readonly unknown[], today: string): ReadTransactions => {
  const seen = new Map<string, number>();
  const transactions: { transaction: BankTransaction; raw: string }[] = [];
  const unreadable: string[] = [];
  for (const row of rows) {
    const result = readRow(row, today);
    if (!result.ok) {
      unreadable.push(`row ${rowId(row)}: ${result.error.join(', ')}`);
      continue;
    }
    if (result.value === null) continue;
    const { identity, facts } = result.value;
    const slot = `${facts.state}|${keyOf(identity, 1)}`;
    const occurrence = (seen.get(slot) ?? 0) + 1;
    seen.set(slot, occurrence);
    if (occurrence > 1 && identity.kind === 'reference') continue;
    const key = keyOf(identity, occurrence);
    transactions.push({ transaction: { key, ...facts }, raw: JSON.stringify(row) });
  }
  return { transactions, unreadable };
};

// ─── What to fetch ────────────────────────────────────────────────────────────

export type FetchWindow =
  /** Everything the bank gives. Only the first hour of a consent is sure to reach past 90 days. */
  { readonly kind: 'history' } | { readonly kind: 'since'; readonly from: string };

/** Banks book late: each sync reads this many days before the last one again. */
const OVERLAP_DAYS = 10;
/** Past this gap a dated request nears the 90-day limit, so ask for all there is. */
const LONGEST_GAP_DAYS = 75;

/** How far an account has been read under its current consent. */
export type AccountHistory =
  | { readonly kind: 'due'; readonly syncedAt: Date | null }
  | { readonly kind: 'read'; readonly syncedAt: Date };

/**
 * A sync always ends with a dated read. When history is due it comes first: Jyske's full history
 * holds booked rows only, and the bills to come are in the dated answer.
 */
type FetchPlan = { readonly history: boolean; readonly from: string };

export const fetchPlan = (account: AccountHistory, now: Date): FetchPlan => {
  const history =
    account.kind === 'due' ||
    now.getTime() - account.syncedAt.getTime() > LONGEST_GAP_DAYS * MS_PER_DAY;
  const last = history ? now : account.syncedAt;
  const from = new Date(last.getTime() - OVERLAP_DAYS * MS_PER_DAY);
  return { history, from: from.toISOString().slice(0, 10) };
};

/** A retry must not spend the bank's limit of about four unattended reads a day. */
export const readToday = (account: AccountHistory, now: Date): boolean =>
  account.kind === 'read' &&
  localDate(account.syncedAt, BANK_TIME_ZONE) === localDate(now, BANK_TIME_ZONE);

// ─── What the user is told ────────────────────────────────────────────────────

export type AccountSync =
  | {
      readonly kind: 'synced';
      readonly label: string;
      readonly added: number;
      readonly unreadable: readonly string[];
    }
  | {
      readonly kind: 'failed';
      readonly label: string;
      readonly error: BankError;
      /** Of the history read, when that succeeded before the failure. */
      readonly unreadable: readonly string[];
    }
  /** The current consent leaves the account out, or the bank lets nothing be fetched for it. */
  | { readonly kind: 'not-covered'; readonly label: string };

/** What a sync prints. It is complete when no account failed and at least one was read. */
export const syncReport = (results: readonly AccountSync[]) => ({
  accounts: results.map((r) =>
    r.kind === 'failed' ? { ...r, error: describeBankError(r.error) } : r,
  ),
  complete: results.every((r) => r.kind !== 'failed') && results.some((r) => r.kind === 'synced'),
});

type UnreadableRows = { readonly label: string; readonly rows: readonly string[] };

type ConsentTerm = { readonly bankName: string; readonly validUntil: Date };

const RELINK = 'Reply "link bank" and I will send you a new MitID link.';
const REMIND_AT_DAYS: ReadonlySet<number> = new Set([14, 7, 3, 1]);

/** A reminder on days 14, 7, 3 and 1 before the consent ends, then once a week. */
export const consentReminder = (consent: ConsentTerm, now: Date): string | null => {
  const left = Math.ceil((consent.validUntil.getTime() - now.getTime()) / MS_PER_DAY);
  if (left > 0) {
    return REMIND_AT_DAYS.has(left)
      ? `🏦 ${consent.bankName}: the access ends in ${left === 1 ? '1 day' : `${left} days`}. ${RELINK}`
      : null;
  }
  return left % 7 === 0
    ? `🏦 ${consent.bankName}: the access has ended, so nothing new is fetched. ${RELINK}`
    : null;
};

/**
 * The scheduled run's message: consent reminders, an early withdrawal, and the rows found unreadable
 * today. Null does not mean every account was read: the caller throws for other failures.
 */
export const syncMessage = (
  consents: readonly ConsentTerm[],
  results: readonly AccountSync[],
  unreadableToday: readonly UnreadableRows[],
  now: Date,
): string | null => {
  const reminders = consents.flatMap((consent) => consentReminder(consent, now) ?? []);
  // Ended before its date: the bank or the user withdrew it, which no reminder announced.
  const withdrawn =
    consents.some((consent) => consent.validUntil > now) &&
    results.some((r) => r.kind === 'failed' && r.error.kind === 'consent-ended')
      ? [`🏦 The bank ended the access early. ${RELINK}`]
      : [];
  const unreadable = unreadableToday.flatMap(({ label, rows }) =>
    rows.length > 0
      ? [`🏦 ${label}: ${rows.length} transactions could not be read and are missing (${rows[0]}).`]
      : [],
  );
  const lines = [...reminders, ...withdrawn, ...unreadable];
  return lines.length === 0 ? null : lines.join('\n');
};

// ─── Questions about the ledger ───────────────────────────────────────────────

export type LedgerTransaction = BankTransaction & { readonly accountId: string };

export type StoredTransaction = LedgerTransaction & {
  /** The sync that first stored the row. A pending row is stored anew at every sync. */
  readonly firstSeenAt: Date;
};

/** Jyske calls every account "Totalkonto": the last digits tell them apart. */
export const accountName = (account: {
  readonly label: string;
  readonly number: string | null;
}): string =>
  account.number === null ? account.label : `${account.label} …${account.number.slice(-4)}`;

/**
 * Money moved between the user's own accounts is neither spent nor earned. Jyske does not say which
 * account the other end is, so an outgoing row is paired with an incoming one of the same amount on
 * the same day in another account, each used once.
 */
export const ownTransfers = (
  transactions: readonly LedgerTransaction[],
): ReadonlySet<LedgerTransaction> => {
  const paired = new Set<LedgerTransaction>();
  for (const out of transactions) {
    if (out.hundredths >= 0) continue;
    const arrival = transactions.find(
      (t) =>
        t.hundredths === -out.hundredths &&
        t.currency === out.currency &&
        t.date === out.date &&
        t.accountId !== out.accountId &&
        !paired.has(t),
    );
    if (arrival !== undefined) paired.add(out).add(arrival);
  }
  return paired;
};

/**
 * What a transaction is called in an answer. Whoever sends money writes the text and the name,
 * so an incoming payment's words are withheld from an agent that has a shell (ADR 0020). Only money
 * out shows its words: a row of 0.00 does not say who wrote it.
 */
export const transactionLabel = (
  transaction: Pick<BankTransaction, 'hundredths' | 'counterparty' | 'text'>,
): string =>
  transaction.hundredths < 0
    ? (transaction.counterparty ?? (transaction.text || '(no text)'))
    : '(incoming payment: text withheld)';

type TransactionLine = {
  readonly date: string;
  readonly amount: string;
  readonly what: string;
  readonly account: string | null;
  readonly mcc: string | null;
  readonly pending: boolean;
  readonly ownTransfer: boolean;
};

/**
 * The transactions as an agent may see them. `match` searches what is shown, never the withheld
 * words: a hit would tell what they say.
 */
export const transactionLines = (
  transactions: readonly LedgerTransaction[],
  accounts: readonly {
    readonly id: string;
    readonly label: string;
    readonly number: string | null;
  }[],
  match: string,
): readonly TransactionLine[] => {
  const names = new Map(accounts.map((a) => [a.id, accountName(a)]));
  const own = ownTransfers(transactions);
  const wanted = match.toLowerCase();
  return transactions
    .map((t) => ({
      date: t.date,
      amount: formatAmount(t.hundredths, t.currency),
      what: transactionLabel(t),
      account: names.get(t.accountId) ?? null,
      mcc: t.mcc,
      pending: t.state === 'pending',
      ownTransfer: own.has(t),
    }))
    .filter((line) => line.what.toLowerCase().includes(wanted));
};

type Period = { readonly from: IsoDate; readonly to: IsoDate };
type PeriodError = 'no-start' | 'not-a-day' | 'reversed';

export const describePeriodError = (error: PeriodError): string => PERIOD_PROBLEM[error];

const PERIOD_PROBLEM: Record<PeriodError, string> = {
  'no-start': '--from YYYY-MM-DD is required',
  'not-a-day': 'dates are YYYY-MM-DD, and the day must exist',
  reversed: '--from is after --to (without --to, the period ends today)',
};

/** The days a question is about, both included. */
export const parsePeriod = (from: string | undefined, to: string): Result<Period, PeriodError> => {
  if (from === undefined) return err('no-start');
  const period = z.object({ from: isoDateSchema, to: isoDateSchema }).safeParse({ from, to });
  if (!period.success) return err('not-a-day');
  return period.data.from <= period.data.to ? ok(period.data) : err('reversed');
};

/** Jyske's marks before a payee: a card purchase (with a number or its date), and Betalingsservice. */
const CARD_MARK = /^(?:VDK \d{2}\.\d{2}\.\d{2}|VD \d{5}|DK \d{5}) /;
const DIRECT_DEBIT_MARK = /^BS /;

/**
 * One name for one payee. `VD 00012 SHOP 100 EXAMPLE STREET` and `DK 12345 Shop 200 Sample Road`
 * are both Shop: in a card purchase, the first number after the name is the shop's and an address
 * follows it, so both are cut.
 */
export const payeeName = (label: string): string =>
  CARD_MARK.test(label)
    ? label.replace(CARD_MARK, '').replace(/(\S)\s+\d+(?:\s.*)?$/, '$1')
    : label.replace(DIRECT_DEBIT_MARK, '');

export type SpendingLine = {
  readonly payee: string;
  readonly currency: string;
  readonly hundredths: number;
  readonly count: number;
};

/** Money out per payee, largest first. Transfers between own accounts do not count. */
export const spendingByPayee = (
  transactions: readonly LedgerTransaction[],
): readonly SpendingLine[] => {
  const own = ownTransfers(transactions);
  const lines = new Map<string, SpendingLine>();
  for (const transaction of transactions) {
    if (transaction.hundredths >= 0 || own.has(transaction)) continue;
    const payee = payeeName(transactionLabel(transaction));
    const id = `${transaction.currency}|${payee.toLowerCase()}`;
    const line = lines.get(id);
    lines.set(id, {
      payee: line?.payee ?? payee,
      currency: transaction.currency,
      hundredths: (line?.hundredths ?? 0) - transaction.hundredths,
      count: (line?.count ?? 0) + 1,
    });
  }
  return [...lines.values()].sort((a, b) => b.hundredths - a.hundredths);
};
