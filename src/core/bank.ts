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
import { MS_PER_DAY, MS_PER_HOUR } from './credential-health.js';
import { hash53Hex } from './short-hash.js';
import { type Result, err, ok } from './types.js';

// ─── Banks ────────────────────────────────────────────────────────────────────

/** A bank as Enable Banking names it. */
export type Bank = {
  readonly name: string;
  readonly country: string;
  /** The longest consent the bank accepts (`maximum_consent_validity` in GET /aspsps). */
  readonly consentDays: number;
};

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
const issuesOf = (error: z.ZodError): readonly string[] =>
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

/** `"1234.5"` → 123450. Refuses what hundredths cannot hold exactly. */
export const parseAmount = (raw: string): Result<number, string> => {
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

/** Read the address the user copied after approving. */
export const parseCallback = (pasted: string): Result<Callback, string> => {
  const text = pasted.trim();
  if (!URL.canParse(text)) return err('that is not a web address: copy the whole address bar');
  const params = new URL(text).searchParams;
  const refusal = params.get('error');
  if (refusal !== null) return err(`the approval did not go through: ${refusal}`);
  const code = params.get('code');
  const state = params.get('state');
  return code && state
    ? ok({ code, state })
    : err('the address has no code and state: copy the whole address bar');
};

// ─── Balances ─────────────────────────────────────────────────────────────────

export type Balance = {
  readonly type: string;
  readonly hundredths: number;
  readonly currency: string;
};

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

const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .nullish();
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

/** `null`: a cancelled or rejected row, which moved no money. */
const readRow = (row: unknown, today: string): Result<BankTransaction | null, string> => {
  const parsed = transactionSchema.safeParse(row);
  if (!parsed.success) return err(issuesOf(parsed.error).join(', '));
  const wire = parsed.data;
  if (wire.status === 'CNCL' || wire.status === 'RJCT') return ok(null);

  const outgoing = wire.credit_debit_indicator === 'DBIT';
  const size = Math.abs(wire.transaction_amount.hundredths);
  const state = wire.status === 'BOOK' ? 'booked' : 'pending';
  const known = wire.booking_date ?? wire.value_date ?? wire.transaction_date;
  const date = known ?? (state === 'pending' ? today : null);
  if (date === null) return err('booked without a date');

  const hundredths = outgoing && size !== 0 ? -size : size;
  const counterparty = (outgoing ? wire.creditor : wire.debtor)?.name?.trim() || null;
  const text = (wire.remittance_information ?? []).join(' ').replace(/\s+/g, ' ').trim();
  // A bank reference is not promised to be unique on its own; with the date and amount, which a
  // booked transaction never changes, two transactions cannot replace each other.
  const facts = `${date}|${hundredths}|${wire.transaction_amount.currency}`;
  return ok({
    key: wire.entry_reference
      ? `ref:${wire.entry_reference}|${facts}`
      : `text:${facts}|${counterparty ?? ''}|${text}`,
    state,
    date,
    hundredths,
    currency: wire.transaction_amount.currency,
    counterparty,
    text,
    mcc: wire.merchant_category_code ?? null,
  });
};

/**
 * Read one complete fetch. Cancelled and rejected rows moved no money and are left out.
 * Two rows with one bank reference are the same transaction. Without a reference, equal rows
 * are two equal purchases and are numbered; a fetch covers whole days, so the numbers hold.
 */
export const readTransactions = (rows: readonly unknown[], today: string): ReadTransactions => {
  const seen = new Map<string, number>();
  const transactions: { transaction: BankTransaction; raw: string }[] = [];
  const unreadable: string[] = [];
  for (const row of rows) {
    const result = readRow(row, today);
    if (!result.ok) unreadable.push(`row ${rowId(row)}: ${result.error}`);
    const transaction = result.ok ? result.value : null;
    if (transaction === null) continue;
    const slot = `${transaction.state}|${transaction.key}`;
    const earlier = seen.get(slot) ?? 0;
    seen.set(slot, earlier + 1);
    if (earlier > 0 && transaction.key.startsWith('ref:')) continue;
    const key = earlier === 0 ? transaction.key : `${transaction.key}#${earlier + 1}`;
    transactions.push({ transaction: { ...transaction, key }, raw: JSON.stringify(row) });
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

export const fetchWindow = (
  account: { readonly historyDue: boolean; readonly syncedAt: Date | null },
  now: Date,
): FetchWindow => {
  if (account.historyDue || account.syncedAt === null) return { kind: 'history' };
  if (now.getTime() - account.syncedAt.getTime() > LONGEST_GAP_DAYS * MS_PER_DAY) {
    return { kind: 'history' };
  }
  const from = new Date(account.syncedAt.getTime() - OVERLAP_DAYS * MS_PER_DAY);
  return { kind: 'since', from: from.toISOString().slice(0, 10) };
};

// ─── What the user is told ────────────────────────────────────────────────────

export type AccountSync =
  | {
      readonly kind: 'synced';
      readonly label: string;
      readonly added: number;
      readonly unreadable: readonly string[];
    }
  | { readonly kind: 'failed'; readonly label: string; readonly error: BankError };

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

/** The scheduled run's message: silence means every account was read in full. */
export const syncMessage = (
  consents: readonly ConsentTerm[],
  results: readonly AccountSync[],
  now: Date,
): string | null => {
  const reminders = consents.flatMap((consent) => consentReminder(consent, now) ?? []);
  // Ended before its date: the bank or the user withdrew it, which no reminder announced.
  const withdrawn =
    consents.some((consent) => consent.validUntil > now) &&
    results.some((r) => r.kind === 'failed' && r.error.kind === 'consent-ended')
      ? [`🏦 The bank ended the access early. ${RELINK}`]
      : [];
  const unreadable = results.flatMap((r) =>
    r.kind === 'synced' && r.unreadable.length > 0
      ? [
          `🏦 ${r.label}: ${r.unreadable.length} transactions could not be read and are missing (${r.unreadable[0]}).`,
        ]
      : [],
  );
  const lines = [...reminders, ...withdrawn, ...unreadable];
  return lines.length === 0 ? null : lines.join('\n');
};

// ─── Questions about the ledger ───────────────────────────────────────────────

export type LedgerTransaction = BankTransaction & { readonly accountId: string };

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
 * so an incoming payment's words are withheld from an agent that has a shell (ADR 0020).
 */
export const transactionLabel = (
  transaction: Pick<BankTransaction, 'hundredths' | 'counterparty' | 'text'>,
): string =>
  transaction.hundredths > 0
    ? '(incoming payment: text withheld)'
    : (transaction.counterparty ?? (transaction.text || '(no text)'));

/** Jyske's marks before a payee: a card purchase (with a number or its date), and Betalingsservice. */
const CARD_MARK = /^(?:VDK \d{2}\.\d{2}\.\d{2}|VD \d{5}|DK \d{5}) /;
const DIRECT_DEBIT_MARK = /^BS /;

/**
 * One name for one payee. `VD 00012 SHOP 100 EXAMPLE STREET` and `DK 12345 Shop 200 Sample Road`
 * are both Shop: in a card purchase, a number after the name is the shop and what follows its address.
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
