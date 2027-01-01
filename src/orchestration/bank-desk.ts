// ─── Bank Desk (/bank orchestration) ─────────────────────────────────────────
//
// Handles `/bank [status | sync | link | authorize <address>]` natively in the
// host process for authorized private chats. Keeps `~/.config/reclaw/enable-banking/`
// off the agent sandbox (ADR 0020) and prevents overlapping mutating calls so one
// accidental double-tap cannot burn two of Jyske's ~4 daily reads.

import { match } from 'ts-pattern';
import {
  BANK_MISSING_ADDRESS,
  BANK_USAGE,
  type BankAccountStatus,
  type BankCommand,
  type BankCommandError,
  formatBankAuthorize,
  formatBankLink,
  formatBankReplies,
  formatBankStatus,
  formatBankSync,
} from '../core/bank-desk.js';
import type { BankLedger } from '../core/bank-ports.js';
import { JYSKE_BANK, accountName, describeBankError, describeLinkError } from '../core/bank.js';
import { errorMessage } from '../core/error-message.js';
import type { Result, TelegramUserId } from '../core/types.js';
import type { BankLedgerRunner, BankPortsRunner } from '../infra/bank-ports.js';
import type { TelegramSender } from '../infra/telegram-send.js';
import { acceptConsent, linkBank, syncBank } from './bank-sync.js';

export const BANK_ONLY_IN_PRIVATE = 'Bank commands work only in your own chat with me.';
export const BANK_BUSY = 'A bank sync or link is already running — try again in a moment.';

/** Disable markup parsing and link previews (bank labels, errors, and callback URLs). */
const PLAIN = { plain: true, noPreview: true } as const;

export type BankDeskDeps = Readonly<{
  readonly withLedger: BankLedgerRunner;
  readonly withPorts: BankPortsRunner;
  readonly telegram: Pick<TelegramSender, 'sendMessage' | 'sendChunkedMessage'>;
  /** Authorized private chat IDs. Bank commands work in no other chat. */
  readonly chatIds: readonly TelegramUserId[];
  readonly newState: () => string;
  readonly now: () => Date;
}>;

export type BankDesk = Readonly<{
  readonly handle: (
    chatId: number,
    request: Result<BankCommand, BankCommandError>,
  ) => Promise<void>;
}>;

function snapshotAccounts(ledger: BankLedger): readonly BankAccountStatus[] {
  return ledger.accounts().map((account) => ({
    account: accountName(account),
    bank: account.bankName,
    covered: account.uid !== null,
    syncedAt: account.history.syncedAt,
    balances: ledger.latestBalances(account.id),
  }));
}

async function runStatus(deps: BankDeskDeps): Promise<string> {
  return deps.withLedger((ledger) =>
    formatBankStatus(ledger.consents(), snapshotAccounts(ledger), deps.now()),
  );
}

async function runSync(deps: BankDeskDeps): Promise<string> {
  return deps.withPorts(async (ports) => {
    const results = await syncBank(ports, 'all');
    return formatBankSync(results, snapshotAccounts(ports.ledger));
  });
}

async function runLink(deps: BankDeskDeps): Promise<string> {
  return deps.withPorts(async (ports) => {
    const started = await linkBank(ports, JYSKE_BANK, deps.newState());
    return started.ok
      ? formatBankLink(started.value)
      : `Bank link failed: ${describeBankError(started.error)}`;
  });
}

async function runAuthorize(deps: BankDeskDeps, address: string): Promise<string> {
  return deps.withPorts(async (ports) => {
    const accepted = await acceptConsent(ports, address);
    if (!accepted.ok) return `Bank authorization failed: ${describeLinkError(accepted.error)}`;
    // Full history may last only an hour after MitID approval, so sync immediately.
    const results = await syncBank(ports, 'all');
    return formatBankAuthorize(results, snapshotAccounts(ports.ledger));
  });
}

async function safeRun(action: string, work: () => Promise<string>): Promise<string> {
  try {
    return await work();
  } catch (thrown) {
    const detail = errorMessage(thrown);
    console.error(`[bank-desk] ${action} failed: ${detail}`);
    return `Bank ${action} failed: ${detail}`;
  }
}

export function createBankDesk(deps: BankDeskDeps): BankDesk {
  let busy = false;

  const runExclusive = async (
    chatId: number,
    action: string,
    work: () => Promise<string>,
  ): Promise<void> => {
    if (busy) {
      await deps.telegram.sendMessage(chatId, BANK_BUSY, PLAIN);
      return;
    }
    busy = true;
    try {
      const reply = await safeRun(action, work);
      await deps.telegram.sendChunkedMessage(chatId, formatBankReplies(reply), PLAIN);
    } finally {
      busy = false;
    }
  };

  return {
    handle: async (chatId, request) => {
      if (!deps.chatIds.some((id) => id === chatId)) {
        await deps.telegram.sendMessage(chatId, BANK_ONLY_IN_PRIVATE, PLAIN);
        return;
      }
      if (!request.ok) {
        const message = match(request.error)
          .with({ kind: 'missing-address' }, () => BANK_MISSING_ADDRESS)
          .with({ kind: 'usage' }, () => BANK_USAGE)
          .exhaustive();
        await deps.telegram.sendMessage(chatId, message, PLAIN);
        return;
      }
      await match(request.value)
        .with({ kind: 'status' }, async () => {
          const reply = await safeRun('status', () => runStatus(deps));
          await deps.telegram.sendChunkedMessage(chatId, formatBankReplies(reply), PLAIN);
        })
        .with({ kind: 'sync' }, () => runExclusive(chatId, 'sync', () => runSync(deps)))
        .with({ kind: 'link' }, () => runExclusive(chatId, 'link', () => runLink(deps)))
        .with({ kind: 'authorize' }, ({ address }) =>
          runExclusive(chatId, 'authorize', () => runAuthorize(deps, address)),
        )
        .exhaustive();
    },
  };
}
