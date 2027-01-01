// ─── Merge Desk (/prs & /pr orchestration) ───────────────────────────────────
//
// Runs `merge-desk list` on the host in response to `/prs` or `/pr` and sends the
// plain-text overview to the authorized user's private chat. Formatting,
// pagination and parsing live in src/core/merge-desk.ts.

import { match } from 'ts-pattern';
import { errorMessage } from '../core/error-message.js';
import type { MergeDeskListOutcome } from '../core/host-inputs.js';
import {
  PRS_USAGE,
  type PrsCommand,
  type PrsCommandError,
  formatPrsReplies,
} from '../core/merge-desk.js';
import type { Result, TelegramUserId } from '../core/types.js';
import type { TelegramSender } from '../infra/telegram-send.js';

export const PRS_ONLY_IN_PRIVATE = 'Pull requests are listed only in your own chat with me.';

/** Disable markup parsing and link previews (PR titles and decline reasons are untrusted text). */
const PLAIN = { plain: true, noPreview: true } as const;

export type MergeDeskDeps = Readonly<{
  readonly runList: () => Promise<MergeDeskListOutcome>;
  readonly telegram: Pick<TelegramSender, 'sendMessage' | 'sendChunkedMessage'>;
  /** Authorized private chat IDs. Pull requests are shown in no other chat. */
  readonly chatIds: readonly TelegramUserId[];
}>;

export type MergeDesk = Readonly<{
  readonly handle: (chatId: number, request: Result<PrsCommand, PrsCommandError>) => Promise<void>;
}>;

const safeRunList = async (
  runList: () => Promise<MergeDeskListOutcome>,
): Promise<MergeDeskListOutcome> => {
  try {
    const outcome = await runList();
    if (!outcome.ok) console.error(`[merge-desk] merge-desk list failed: ${outcome.detail}`);
    return outcome;
  } catch (thrown) {
    const detail = errorMessage(thrown);
    console.error(`[merge-desk] merge-desk list threw: ${detail}`);
    return { ok: false, detail };
  }
};

export function createMergeDesk(deps: MergeDeskDeps): MergeDesk {
  return {
    handle: async (chatId, request) => {
      if (!deps.chatIds.some((id) => id === chatId)) {
        await deps.telegram.sendMessage(chatId, PRS_ONLY_IN_PRIVATE, PLAIN);
        return;
      }
      if (!request.ok) {
        const message = match(request.error)
          .with({ kind: 'unexpected-args' }, () => PRS_USAGE)
          .exhaustive();
        await deps.telegram.sendMessage(chatId, message, PLAIN);
        return;
      }
      await match(request.value)
        .with({ kind: 'list' }, async () => {
          const outcome = await safeRunList(deps.runList);
          await deps.telegram.sendChunkedMessage(chatId, formatPrsReplies(outcome), PLAIN);
        })
        .exhaustive();
    },
  };
}
