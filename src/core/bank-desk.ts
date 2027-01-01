// ─── Bank Desk (/bank functional core) ───────────────────────────────────────
//
// Pure parsing and plain-text formatting for the `/bank` Telegram command, which
// checks balances, runs an on-demand sync, or handles MitID linking on the host
// without exposing `~/.config/reclaw/enable-banking/` to an agent sandbox (ADR 0020).

import { match } from 'ts-pattern';
import {
  type AccountSync,
  BANK_TIME_ZONE,
  type DatedBalances,
  describeBankError,
  formatAmount,
} from './bank.js';
import { localDate } from './clock.js';
import { MS_PER_DAY } from './credential-health.js';
import { splitMessage } from './message-splitter.js';
import { type Result, err, ok } from './types.js';

const BANK_COMMAND_RE = /^\/bank(?:\s+([\s\S]*))?$/i;
const MAX_MESSAGE_LENGTH = 4096;

export const BANK_USAGE = 'Usage: /bank [status | sync | link | authorize <address>]';
export const BANK_MISSING_ADDRESS = 'Missing callback address. Usage: /bank authorize <address>';

export type BankCommand =
  | { readonly kind: 'status' }
  | { readonly kind: 'sync' }
  | { readonly kind: 'link' }
  | { readonly kind: 'authorize'; readonly address: string };

export type BankCommandError = { readonly kind: 'missing-address' } | { readonly kind: 'usage' };

export type BankConsentStatus = Readonly<{
  readonly bankName: string;
  readonly validUntil: Date;
}>;

export type BankAccountStatus = Readonly<{
  readonly account: string;
  readonly bank: string;
  readonly covered: boolean;
  readonly syncedAt: Date | null;
  readonly balances: DatedBalances | null;
}>;

/** Strip one pair of matching surrounding single or double quotes, if present. */
function stripOuterQuotes(value: string): string {
  const first = value[0];
  const last = value.at(-1);
  if (value.length >= 2 && (first === "'" || first === '"') && first === last) {
    return value.slice(1, -1).trim();
  }
  return value;
}

/** Parse a Telegram `/bank` message. Null when the text is not a `/bank` command. */
export function parseBankCommand(text: string): Result<BankCommand, BankCommandError> | null {
  const matched = BANK_COMMAND_RE.exec(text.trim());
  if (matched === null) return null;
  const rest = (matched[1] ?? '').trim();
  if (rest === '') return ok({ kind: 'status' });
  const parts = rest.split(/\s+/);
  const sub = (parts[0] ?? '').toLowerCase();
  if (sub === 'status' && parts.length === 1) return ok({ kind: 'status' });
  if (sub === 'sync' && parts.length === 1) return ok({ kind: 'sync' });
  if (sub === 'link' && parts.length === 1) return ok({ kind: 'link' });
  if (sub === 'authorize') {
    if (parts.length === 1) return err({ kind: 'missing-address' });
    if (parts.length > 2) return err({ kind: 'usage' });
    const address = stripOuterQuotes(parts[1] ?? '');
    return address === '' ? err({ kind: 'missing-address' }) : ok({ kind: 'authorize', address });
  }
  return err({ kind: 'usage' });
}

function formatConsentLine(consent: BankConsentStatus, now: Date): string {
  const until = localDate(consent.validUntil, BANK_TIME_ZONE);
  const daysLeft = Math.ceil((consent.validUntil.getTime() - now.getTime()) / MS_PER_DAY);
  if (daysLeft <= 0) {
    return `${consent.bankName}: access ended on ${until} — run /bank link to reconnect`;
  }
  const dayWord = daysLeft === 1 ? '1 day' : `${daysLeft} days`;
  return `${consent.bankName}: access until ${until} (${dayWord} left)`;
}

/** Format one account's stored balances on separate lines (never summed: ADR 0020). */
function formatBalanceLines(balances: DatedBalances | null): readonly string[] {
  if (balances === null || balances.balances.length === 0) return ['  no balances stored yet'];
  return balances.balances.map(
    (b) => `  ${b.type} ${formatAmount(b.hundredths, b.currency)} (${balances.date})`,
  );
}

function formatAccountStatus(account: BankAccountStatus): string {
  const coverage = account.covered ? '' : ' (not covered)';
  const synced =
    account.syncedAt === null
      ? 'never synced'
      : `last sync ${localDate(account.syncedAt, BANK_TIME_ZONE)}`;
  return [
    `• ${account.account}${coverage} — ${synced}`,
    ...formatBalanceLines(account.balances),
  ].join('\n');
}

/** Format `/bank status` as plain text for Telegram. */
export function formatBankStatus(
  consents: readonly BankConsentStatus[],
  accounts: readonly BankAccountStatus[],
  now: Date,
): string {
  if (consents.length === 0 && accounts.length === 0) {
    return 'No bank accounts linked yet. Run /bank link to connect.';
  }
  const sections: string[] = [];
  if (consents.length > 0) {
    sections.push(consents.map((c) => formatConsentLine(c, now)).join('\n'));
  }
  if (accounts.length > 0) {
    sections.push(accounts.map(formatAccountStatus).join('\n'));
  }
  return sections.join('\n\n');
}

function unreadableSuffix(unreadable: readonly string[]): string {
  if (unreadable.length === 0) return '';
  return `, ${unreadable.length} unreadable (${unreadable[0]})`;
}

function formatSyncAccount(
  result: AccountSync,
  byLabel: ReadonlyMap<string, BankAccountStatus>,
): string {
  return match(result)
    .with({ kind: 'synced' }, (r) => {
      const head = `• ${r.label}: +${r.added} booked${unreadableSuffix(r.unreadable)}`;
      const balances = byLabel.get(r.label)?.balances ?? null;
      return balances === null ? head : [head, ...formatBalanceLines(balances)].join('\n');
    })
    .with(
      { kind: 'failed' },
      (r) =>
        `• ${r.label}: failed — ${describeBankError(r.error)}${unreadableSuffix(r.unreadable)}`,
    )
    .with({ kind: 'not-covered' }, (r) => `• ${r.label}: not covered by current consent`)
    .exhaustive();
}

function syncHeading(results: readonly AccountSync[]): string {
  if (results.some((r) => r.kind === 'failed')) return 'Bank sync finished with errors:';
  if (!results.some((r) => r.kind === 'synced')) {
    return 'Bank sync skipped (no covered accounts):';
  }
  const totalAdded = results.reduce((sum, r) => sum + (r.kind === 'synced' ? r.added : 0), 0);
  return `Bank sync complete (+${totalAdded} booked):`;
}

/** Format `/bank sync` results together with the latest stored balances. */
export function formatBankSync(
  results: readonly AccountSync[],
  accounts: readonly BankAccountStatus[],
): string {
  if (results.length === 0) return 'No linked bank accounts to sync.';
  const byLabel = new Map(accounts.map((a) => [a.account, a]));
  const lines = results.map((r) => formatSyncAccount(r, byLabel));
  return `${syncHeading(results)}\n\n${lines.join('\n')}`;
}

/** Format `/bank link` instructions with the MitID approval URL. */
export function formatBankLink(url: string): string {
  return [
    'Approve access with MitID:',
    url,
    '',
    'The browser will end on a page that does not load — copy the full address bar URL and send:',
    '/bank authorize <address>',
  ].join('\n');
}

/** Format `/bank authorize` after consent is saved and the initial sync finishes. */
export function formatBankAuthorize(
  results: readonly AccountSync[],
  accounts: readonly BankAccountStatus[],
): string {
  return `Bank linked.\n\n${formatBankSync(results, accounts)}`;
}

/** Split a formatted reply into Telegram-sized messages without losing content. */
export const formatBankReplies = (reply: string): readonly string[] =>
  reply.length === 0 ? [''] : splitMessage(reply, MAX_MESSAGE_LENGTH);
