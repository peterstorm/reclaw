import { match } from 'ts-pattern';
import { type AskRejection, formatAskRejection } from '../core/ask-rejection.js';
import { parseAskCommand } from '../core/ask-request.js';
import { type BankCommand, type BankCommandError, parseBankCommand } from '../core/bank-desk.js';
import {
  citedSourceIndicesOf,
  extractPassageToSourceMap,
  resolveAnswerCitations,
} from '../core/citation-resolver.js';
import { normalizeCommandDashes } from '../core/command-dashes.js';
import { parseDlqCommand } from '../core/dead-letter.js';
import { isContactsReply } from '../core/dotslash-contacts.js';
import { errorMessage } from '../core/error-message.js';
import { type FoodRequest, foodChoice, parseFoodCommand } from '../core/food-request.js';
import { isMailReply, mailHeader, parseMailQuestion } from '../core/mail-search.js';
import { type PrsCommand, type PrsCommandError, parsePrsCommand } from '../core/merge-desk.js';
import { splitMessage } from '../core/message-splitter.js';
import {
  audioFormatToCode,
  audioLengthToCode,
  parsePodcastCommand,
} from '../core/podcast-request.js';
import {
  type ParsedReminder,
  type ReminderEnqueueOutcome,
  formatReminderEnqueueOutcome,
  formatReminderList,
  isRemindListCommand,
  parseRemindCancelCommand,
  parseRemindCommand,
} from '../core/reminder.js';
import { parseResearchCommand } from '../core/research-request.js';
import { makeResearchJobData } from '../core/research-types.js';
import type { SourceMeta } from '../core/research-types.js';
import {
  type RunRejection,
  findRunSkill,
  formatRunRejection,
  manualRunWindow,
  parseRunCommand,
} from '../core/run-command.js';
import type { ConversationLineage } from '../core/session.js';
import { isTmuxCommand } from '../core/tmux-pane.js';
import {
  type AgentBackendName,
  type JobId,
  type ReplyContext,
  type Result,
  type SkillConfig,
  type SkillRegistry,
  type TelegramIngressKind,
  type TelegramUserId,
  err,
  makeChatJob,
  makePodcastJob,
  makeRecurringReminderJob,
  makeReminderJob,
  makeScheduledJob,
  makeTelegramIngressJobId,
  makeTelegramUserId,
  ok,
} from '../core/types.js';
import {
  type PowerCommand,
  type PowerCommandError,
  isPowerCommand,
  parsePowerCommand,
} from '../core/workstation-power.js';
import type { NotebookLMAdapter } from '../infra/notebooklm-client.js';
import type { Queues } from '../infra/queue.js';
import type { QuotaTracker } from '../infra/quota-tracker.js';
import { type AskAnswerInput, appendAskAnswer } from '../infra/research-qa-writer.js';
import { type NotebookLookup, findNotebookByTopic } from '../infra/research-vault-lookup.js';
import type { SessionStore } from '../infra/session-store.js';
import type {
  TelegramAdapter,
  TelegramIncomingDisposition,
  TelegramIncomingMessage,
} from '../infra/telegram.js';
import type { BankDesk } from './bank-desk.js';
import { runDlqCommand } from './dlq-command.js';
import type { FoodDesk } from './food-desk.js';
import type { MailSearch } from './mail-handler.js';
import type { MergeDesk } from './merge-desk.js';
import type { PowerDesk } from './power-desk.js';
import type { TmuxDesk } from './tmux-desk.js';

// ─── Types ────────────────────────────────────────────────────────────────────

export type IncomingMessage = TelegramIncomingMessage;

export type MessageRouterDeps = {
  readonly telegram: TelegramAdapter;
  readonly sessionStore: SessionStore;
  readonly queues: Queues;
  readonly quotaTracker: QuotaTracker;
  readonly agentBackend: AgentBackendName;
  /** Resolved fresh on each call so hot-reloaded skills are visible. */
  readonly getSkillRegistry?: () => SkillRegistry;
  /** Lazy-init NotebookLM adapter for /ask. Returns null if creds missing. */
  readonly getNotebookLM?: () => Promise<NotebookLMAdapter | null>;
  /** Vault root path used by /ask to locate hub notes. */
  readonly vaultBasePath?: string;
  /** Answers /mail; absent when no Gmail OAuth client is configured. */
  readonly searchMail?: MailSearch;
  /** Answers /food and a choice from the food plan. */
  readonly askFood: FoodDesk;
  /** Answers /tmux in the chat. */
  readonly showTmux: TmuxDesk['overview'];
  /** Answers /power in the chat. */
  readonly handlePower: PowerDesk['handle'];
  /** Answers /prs and /pr in the chat. */
  readonly handlePrs: MergeDesk['handle'];
  /** Answers /bank in the chat. */
  readonly handleBank: BankDesk['handle'];
};

// ─── Command Discriminated Union ─────────────────────────────────────────────

type Command =
  | { readonly kind: 'new' }
  | { readonly kind: 'remind' }
  | { readonly kind: 'research-status' }
  | { readonly kind: 'research' }
  | { readonly kind: 'podcast' }
  | { readonly kind: 'ask' }
  | { readonly kind: 'mail' }
  /** An error is what to tell the user. */
  | { readonly kind: 'food'; readonly request: Result<FoodRequest, string> }
  | { readonly kind: 'status' }
  | { readonly kind: 'run' }
  | { readonly kind: 'dlq' }
  | { readonly kind: 'tmux' }
  | { readonly kind: 'power'; readonly request: Result<PowerCommand, PowerCommandError> }
  | { readonly kind: 'prs'; readonly request: Result<PrsCommand, PrsCommandError> }
  | { readonly kind: 'bank'; readonly request: Result<BankCommand, BankCommandError> }
  | { readonly kind: 'help' }
  | { readonly kind: 'chat' };

/** Parse raw message text into a Command for exhaustive routing. */
function parseCommandKind(text: string): Command {
  const trimmed = text.trim();
  if (trimmed === '/new') return { kind: 'new' };
  if (trimmed.startsWith('/remind')) return { kind: 'remind' };
  const lower = trimmed.toLowerCase();
  if (lower === '/help') return { kind: 'help' };
  if (lower === '/status') return { kind: 'status' };
  if (lower === '/research-status') return { kind: 'research-status' };
  if (lower.startsWith('/research')) return { kind: 'research' };
  if (lower.startsWith('/podcast')) return { kind: 'podcast' };
  if (lower.startsWith('/ask')) return { kind: 'ask' };
  if (/^\/mail(?:\s|$)/.test(lower)) return { kind: 'mail' };
  if (/^\/food(?:\s|$)/.test(lower)) return { kind: 'food', request: parseFoodCommand(trimmed) };
  if (lower.startsWith('/run')) return { kind: 'run' };
  if (isTmuxCommand(trimmed)) return { kind: 'tmux' };
  if (isPowerCommand(trimmed)) {
    return { kind: 'power', request: parsePowerCommand(trimmed, new Date()) };
  }
  const prs = parsePrsCommand(trimmed);
  if (prs !== null) return { kind: 'prs', request: prs };
  const bank = parseBankCommand(trimmed);
  if (bank !== null) return { kind: 'bank', request: bank };
  if (lower === '/dlq' || lower.startsWith('/dlq ')) return { kind: 'dlq' };
  return { kind: 'chat' };
}

/**
 * What an update asks for. An update carrying files is always chat. A plain reply to a mail
 * answer is another mail question: as chat it would hand the email's text to an agent with tools.
 * A reply that chooses from the food plan needs no agent.
 */
function commandOf(msg: IncomingMessage): Command {
  if (hasAttachments(msg)) return { kind: 'chat' };
  const command = parseCommandKind(msg.text);
  if (command.kind !== 'chat') return command;
  if (isMailReply(msg.replyContext)) return { kind: 'mail' };
  const request = foodChoice(msg.text, msg.replyContext);
  return request === null ? command : { kind: 'food', request };
}

// ─── Router ───────────────────────────────────────────────────────────────────

/** Resolve the stable BullMQ identity owned by one Telegram update. */
function ingressJobId(msg: IncomingMessage, kind: TelegramIngressKind): JobId {
  const result = makeTelegramIngressJobId(msg.updateId, kind);
  if (!result.ok) throw new Error(`Failed to construct Telegram ingress job ID: ${result.error}`);
  return result.value;
}

async function complete(effect: Promise<void>): Promise<undefined> {
  await effect;
  return undefined;
}

/**
 * Route one authenticated Telegram update. The returned promise is the ingress
 * acknowledgement boundary: callers must not advance the update offset until
 * it resolves.
 */
export async function routeMessage(
  received: IncomingMessage,
  deps: MessageRouterDeps,
): Promise<TelegramIncomingDisposition | undefined> {
  // Telegram turns a typed `--flag` into `—flag`; every command parser below expects ASCII.
  const msg = { ...received, text: normalizeCommandDashes(received.text) };
  const userIdResult = makeTelegramUserId(msg.userId);
  if (!userIdResult.ok) {
    console.error(`[router] Invalid userId from Telegram: ${userIdResult.error}`);
    return;
  }

  return match(commandOf(msg))
    .with({ kind: 'new' }, () => complete(routeNewCommand(msg, deps)))
    .with({ kind: 'help' }, () => complete(routeHelpCommand(msg, deps)))
    .with({ kind: 'remind' }, () => complete(routeRemindCommand(msg, deps)))
    .with({ kind: 'research-status' }, () => complete(routeResearchStatus(msg, deps)))
    .with({ kind: 'research' }, () => complete(routeResearchCommand(msg, deps)))
    .with({ kind: 'podcast' }, () => complete(routePodcastCommand(msg, deps)))
    .with({ kind: 'ask' }, () => complete(runAsk(msg, deps)))
    .with({ kind: 'mail' }, () => complete(routeMailCommand(msg, deps)))
    .with({ kind: 'food' }, ({ request }) => complete(routeFoodCommand(msg, request, deps)))
    .with({ kind: 'status' }, () => complete(routeStatusCommand(msg, deps)))
    .with({ kind: 'run' }, () => complete(routeRunCommand(msg, deps)))
    .with({ kind: 'dlq' }, () => complete(routeDlqCommand(msg, deps)))
    .with({ kind: 'tmux' }, () => complete(deps.showTmux(msg.chatId)))
    .with({ kind: 'power' }, ({ request }) => complete(deps.handlePower(msg.chatId, request)))
    .with({ kind: 'prs' }, ({ request }) => complete(deps.handlePrs(msg.chatId, request)))
    .with({ kind: 'bank' }, ({ request }) => complete(deps.handleBank(msg.chatId, request)))
    .with({ kind: 'chat' }, () => routeChatMessage(msg, deps, userIdResult.value))
    .exhaustive();
}

/** An attachment list counts only when it has an entry: an empty list means none. */
function nonEmpty<T>(list: readonly T[] | undefined): list is readonly T[] {
  return list !== undefined && list.length > 0;
}

function hasAttachments(msg: IncomingMessage): boolean {
  return nonEmpty(msg.imagePaths) || nonEmpty(msg.documentPaths) || nonEmpty(msg.storedUploads);
}

// ─── /new ────────────────────────────────────────────────────────────────────

async function routeNewCommand(msg: IncomingMessage, deps: MessageRouterDeps): Promise<void> {
  const now = new Date().toISOString();
  await deps.sessionStore.advance(
    msg.chatId,
    ingressJobId(msg, 'chat'),
    { kind: 'fresh', backend: deps.agentBackend },
    now,
  );
  await deps.telegram.sendMessage(
    msg.chatId,
    'Conversation reset. Next message starts a fresh generation.',
  );
}

// ─── Chat ────────────────────────────────────────────────────────────────────

async function routeChatMessage(
  msg: IncomingMessage,
  deps: MessageRouterDeps,
  userId: TelegramUserId,
): Promise<TelegramIncomingDisposition | undefined> {
  const jobId = ingressJobId(msg, 'chat');
  const now = new Date().toISOString();
  const lineage = await resolveChatLineage(msg, deps.sessionStore, jobId, now);

  const chatJobResult = makeChatJob({
    id: jobId,
    userId,
    text: msg.text,
    chatId: msg.chatId,
    receivedAt: now,
    conversation: {
      generation: lineage.generation,
      revision: lineage.revision,
      backend: lineage.backend,
      sessionId: lineage.sessionId,
    },
    ...(msg.replyContext !== undefined ? { replyContext: chatReplyContext(msg.replyContext) } : {}),
    ...(nonEmpty(msg.imagePaths) ? { imagePaths: msg.imagePaths } : {}),
    ...(nonEmpty(msg.documentPaths) ? { documentPaths: msg.documentPaths } : {}),
    ...(nonEmpty(msg.storedUploads) ? { storedUploads: msg.storedUploads } : {}),
  });

  if (!chatJobResult.ok) {
    await deps.telegram.sendMessage(msg.chatId, `Cannot accept message: ${chatJobResult.error}`);
    return undefined;
  }

  const disposition = await deps.queues.enqueueChat(chatJobResult.value);
  return disposition === 'terminal-duplicate'
    ? ({ kind: 'remove-source-files' } as const)
    : ({ kind: 'retain-source-files' } as const);
}

/**
 * A reply to dotslash.dev contacts is chat, and so is a file sent as a reply to a mail answer, but
 * what strangers wrote stays out of the prompt.
 */
function chatReplyContext(reply: ReplyContext): ReplyContext {
  return isMailReply(reply) || isContactsReply(reply)
    ? { kind: 'non-text', messageId: reply.messageId, author: reply.author }
    : reply;
}

/**
 * The conversation a chat message continues: a reply to a mapped message
 * resumes that message's session; anything else continues the current one.
 */
async function resolveChatLineage(
  msg: IncomingMessage,
  sessionStore: SessionStore,
  jobId: JobId,
  now: string,
): Promise<ConversationLineage> {
  const replyReference =
    msg.replyContext === undefined
      ? null
      : await sessionStore.getMessageReference(msg.chatId, msg.replyContext.messageId);
  return replyReference === null
    ? sessionStore.getCurrent(msg.chatId)
    : sessionStore.advance(
        msg.chatId,
        jobId,
        { kind: 'resume', backend: replyReference.backend, sessionId: replyReference.sessionId },
        now,
      );
}

// ─── /remind sub-router ──────────────────────────────────────────────────────

async function routeRemindCommand(msg: IncomingMessage, deps: MessageRouterDeps): Promise<void> {
  if (isRemindListCommand(msg.text)) {
    const reminders = await deps.queues.listRecurringReminders();
    const mine = reminders.filter((r) => r.chatId === msg.chatId);
    await deps.telegram.sendMessage(
      msg.chatId,
      formatReminderList(mine) ?? 'No active recurring reminders.',
    );
    return;
  }

  const cancelId = parseRemindCancelCommand(msg.text);
  if (cancelId !== null) {
    const removed = await deps.queues.cancelRecurringReminder(cancelId);
    const response = removed
      ? `Cancelled recurring reminder: ${cancelId}`
      : `No recurring reminder found with ID: ${cancelId}`;
    await deps.telegram.sendMessage(msg.chatId, response);
    return;
  }

  // One clock reading for the parse and the confirmation, so "at 14:30" and the
  // echoed time can never straddle a minute boundary.
  const now = new Date();
  const parseResult = parseRemindCommand(msg.text, now);
  if (!parseResult.ok) {
    await deps.telegram.sendMessage(msg.chatId, parseResult.error);
    return;
  }

  const reminder = parseResult.value;
  const outcome =
    reminder.kind === 'recurring' || reminder.kind === 'cron-recurring'
      ? await enqueueRecurringReminder(msg, deps, reminder)
      : await enqueueOneShotReminder(msg, deps, reminder);
  await deps.telegram.sendMessage(msg.chatId, formatReminderEnqueueOutcome(outcome, now));
}

type RecurringReminder = Extract<ParsedReminder, { kind: 'recurring' | 'cron-recurring' }>;
type OneShotReminder = Exclude<ParsedReminder, RecurringReminder>;

async function enqueueRecurringReminder(
  msg: IncomingMessage,
  deps: MessageRouterDeps,
  reminder: RecurringReminder,
): Promise<ReminderEnqueueOutcome> {
  const jobId = ingressJobId(msg, 'recurring');
  const recurringResult = makeRecurringReminderJob({
    id: jobId,
    chatId: msg.chatId,
    text: reminder.text,
    createdAt: new Date().toISOString(),
    schedule:
      reminder.kind === 'cron-recurring'
        ? {
            kind: 'cron',
            cronPattern: reminder.cronPattern,
            cronDescription: reminder.cronDescription,
          }
        : { kind: 'interval', intervalMs: reminder.intervalMs },
    schedulerId: jobId,
  });
  if (!recurringResult.ok) return { kind: 'rejected', reminder, reason: recurringResult.error };
  await deps.queues.enqueueRecurringReminder(recurringResult.value);
  return { kind: 'enqueued', reminder };
}

async function enqueueOneShotReminder(
  msg: IncomingMessage,
  deps: MessageRouterDeps,
  reminder: OneShotReminder,
): Promise<ReminderEnqueueOutcome> {
  const reminderResult = makeReminderJob({
    id: ingressJobId(msg, 'reminder'),
    chatId: msg.chatId,
    text: reminder.text,
    createdAt: new Date().toISOString(),
    delayMs: reminder.delayMs,
  });
  if (!reminderResult.ok) return { kind: 'rejected', reminder, reason: reminderResult.error };
  await deps.queues.enqueueReminder(reminderResult.value);
  return { kind: 'enqueued', reminder };
}

// ─── /research-status ────────────────────────────────────────────────────────

async function routeResearchStatus(msg: IncomingMessage, deps: MessageRouterDeps): Promise<void> {
  const status = await deps.queues.getResearchStatus();
  if (!status.active && status.waiting === 0) {
    await deps.telegram.sendMessage(msg.chatId, 'No research jobs running or queued.');
    return;
  }
  const lines: string[] = [];
  if (status.active) {
    lines.push(
      `Research: "${status.active.topic}"`,
      `State: ${status.active.state}`,
      `Progress: ${status.active.progress}%`,
      `Started: ${status.active.startedAt}`,
    );
  }
  if (status.waiting > 0) {
    lines.push(`\nQueued: ${status.waiting} job(s) waiting`);
  }
  await deps.telegram.sendMessage(msg.chatId, lines.join('\n'));
}

// ─── /research <topic> ───────────────────────────────────────────────────────

async function routeResearchCommand(msg: IncomingMessage, deps: MessageRouterDeps): Promise<void> {
  const hasEnoughQuota = await deps.quotaTracker.hasQuota(5);
  if (!hasEnoughQuota) {
    await deps.telegram.sendMessage(
      msg.chatId,
      'Cannot enqueue research job: daily chat quota too low (need at least 5 remaining).',
    );
    return;
  }

  const researchParseResult = parseResearchCommand(msg.text);
  if (!researchParseResult.ok) {
    await deps.telegram.sendMessage(msg.chatId, researchParseResult.error);
    return;
  }

  const { prompt, sourceHints, generateAudio, generateVideo } = researchParseResult.value;
  const researchJobDataResult = makeResearchJobData({
    prompt,
    now: new Date(),
    sourceHints,
    chatId: msg.chatId,
    generateAudio,
    generateVideo,
  });

  if (!researchJobDataResult.ok) {
    await deps.telegram.sendMessage(
      msg.chatId,
      `Cannot create research job: ${researchJobDataResult.error}`,
    );
    return;
  }

  await deps.queues.enqueueResearch(ingressJobId(msg, 'research'), researchJobDataResult.value);
  const position = await deps.queues.getResearchQueuePosition();

  const mediaFlags = [generateAudio ? 'audio' : null, generateVideo ? 'video' : null].filter(
    Boolean,
  );
  const mediaSuffix =
    mediaFlags.length > 0 ? `\nMedia: ${mediaFlags.join(' + ')} overview will be generated.` : '';

  const promptPreview = prompt.length > 100 ? `${prompt.slice(0, 100)}…` : prompt;
  const confirmMsg =
    position > 1
      ? `Research enqueued.\nFocus: ${promptPreview}\n\nQueue position: ${position} (${position - 1} job(s) ahead)${mediaSuffix}`
      : `Research enqueued.\nFocus: ${promptPreview}\n\nStarting now. Topic will be derived from your prompt.${mediaSuffix}`;

  await deps.telegram.sendMessage(msg.chatId, confirmMsg);
}

// ─── /help ──────────────────────────────────────────────────────────────────

const HELP_TEXT = [
  'Available commands:',
  '',
  '/help — Show this message',
  '/new — Clear session, start fresh conversation',
  '/status — Queue depths, uptime, redis health',
  '/run <skill-id> — Manually trigger a scheduled skill',
  '/dlq — Failed scheduled jobs by skill, fresh vs stale',
  '/dlq retry — Retry fresh failed jobs',
  '/dlq clear — Remove stale/unreadable failed jobs',
  '/tmux — What runs in tmux on this machine. Press a number to look, reply to write to an agent',
  '/power [status|on|off|off --force|off in 2h [--force]|off at 23:30 [--force]|schedule|cancel] — Control the AI workstation via its Shelly plug',
  '/prs (or /pr) — List open pull requests in Merge Desk and what each waits for',
  '/bank [status|sync|link|authorize <address>] — Check bank balances, sync now, or re-link with MitID',
  '',
  '/remind <duration|time> <message> — Set a one-shot reminder',
  '/remind every <interval|day> [at <time>] <message> — Recurring reminder',
  '/remind list — List active recurring reminders',
  '/remind cancel <id> — Cancel a recurring reminder',
  '',
  '/research <prompt> [--audio] [--video] [--link <url>]',
  '  Deep research with NotebookLM + Claude. Topic is derived automatically.',
  '/research-status — Check research job progress',
  '',
  '/ask <topic-slug> <question>',
  '  One-shot question against an existing research notebook.',
  '  Slug = leaf folder under research/runs/ (e.g. code-execution-with-mcp).',
  '',
  '/mail <question>',
  '  Answer a question from Gmail (read-only). Reply to the answer to follow up.',
  '',
  '/food — Suggest dishes for the weekend. Reply "1 and B" to fill the nemlig.com basket.',
  '/food <recipe link> [portions] — What a recipe needs and costs there',
  '/food basket — What the basket has now',
  '',
  '/podcast <vault-path> [--format deep-dive|brief|critique|debate] [--length short|default|long]',
  '  Generate audio podcast from a vault note',
  '  Vault path: use Obsidian "Copy vault path" (e.g. reclaw/core/architecture)',
  '  Defaults: --format deep-dive --length long',
].join('\n');

async function routeHelpCommand(msg: IncomingMessage, deps: MessageRouterDeps): Promise<void> {
  await deps.telegram.sendMessage(msg.chatId, HELP_TEXT);
}

// ─── /ask <topic-slug> <question> ────────────────────────────────────────────

async function runAsk(msg: IncomingMessage, deps: MessageRouterDeps): Promise<void> {
  const target = await resolveAskTarget(msg, deps);
  if (!target.ok) {
    await deps.telegram.sendMessage(msg.chatId, formatAskRejection(target.error));
    return;
  }
  const { notebookLM, notebook, question } = target.value;
  const { lookup } = notebook;

  await deps.telegram.sendMessage(msg.chatId, `Asking notebook: ${lookup.topic}…`);

  const chatResult = await notebookLM.chat(lookup.notebookId, question);
  if (!chatResult.ok) {
    await deps.telegram.sendMessage(msg.chatId, `NotebookLM error: ${chatResult.error.message}`);
    return;
  }

  const sourcesResult = await notebookLM.listSources(lookup.notebookId);
  if (!sourcesResult.ok) {
    await deps.telegram.sendMessage(
      msg.chatId,
      `NotebookLM answered, but source lookup failed; citations are unavailable: ${sourcesResult.error.message}`,
    );
  }
  const sources = sourcesResult.ok ? sourcesResult.value : [];

  const passageMap = extractPassageToSourceMap(chatResult.value.rawData, sources);
  const resolution = resolveAnswerCitations(chatResult.value.text, sources, passageMap);
  const { resolvedText } = resolution;
  const citedSources = citedInOrder(sources, citedSourceIndicesOf(resolution));

  // Complete the best-effort Q&A write before acknowledging the update. A
  // vault failure does not suppress an otherwise valid answer, but it is no
  // longer detached from ingress lifecycle and process shutdown.
  const persisted = await appendAskAnswer({
    ...notebook,
    question,
    resolvedAnswer: resolvedText,
    citedSources,
  });
  if (!persisted.ok) console.error(`[router] /ask: failed to persist Q&A: ${persisted.error}`);

  const reply = formatAskReply(resolvedText, citedSources, lookup);
  await deps.telegram.sendChunkedMessage(msg.chatId, splitMessage(reply));
}

/** A topic's notebook, together with the vault it was resolved against. */
type ResolvedNotebook = Pick<AskAnswerInput, 'vaultBasePath' | 'lookup'>;

type AskTarget = {
  readonly notebookLM: NotebookLMAdapter;
  readonly notebook: ResolvedNotebook;
  readonly question: string;
};

/**
 * Everything /ask needs before it spends a NotebookLM chat: wiring, a parsed
 * command, the topic's notebook, quota, and an adapter.
 */
async function resolveAskTarget(
  msg: IncomingMessage,
  deps: MessageRouterDeps,
): Promise<Result<AskTarget, AskRejection>> {
  const { getNotebookLM, vaultBasePath } = deps;
  if (getNotebookLM === undefined || vaultBasePath === undefined) {
    return err({ kind: 'not-wired' });
  }
  const parsed = parseAskCommand(msg.text);
  if (!parsed.ok) return err({ kind: 'invalid-command', reason: parsed.error });

  const lookup = await findNotebookByTopic(vaultBasePath, parsed.value.slug);
  if (!lookup.ok) return err({ kind: 'topic-unavailable', reason: lookup.error });

  const hasQuota = await deps.quotaTracker.hasQuota(1);
  if (!hasQuota) return err({ kind: 'quota-exhausted' });

  const notebookLM = await getNotebookLM();
  if (notebookLM === null) return err({ kind: 'notebooklm-unconfigured' });

  return ok({
    notebookLM,
    notebook: { vaultBasePath, lookup: lookup.value },
    question: parsed.value.question,
  });
}

/** The cited sources in source-index order; indices with no source are dropped. */
const citedInOrder = (
  sources: readonly SourceMeta[],
  citedSourceIndices: ReadonlySet<number>,
): readonly SourceMeta[] =>
  [...citedSourceIndices]
    .sort((a, b) => a - b)
    .map((i) => sources[i])
    .filter((s): s is SourceMeta => s !== undefined);

function formatAskReply(
  resolvedText: string,
  cited: readonly SourceMeta[],
  lookup: NotebookLookup,
): string {
  const sourcesSection =
    cited.length > 0
      ? `\n\nSources:\n${cited.map((s) => `• ${s.title}\n  ${s.url}`).join('\n')}`
      : '';

  // Hub link is rendered as the vault path so the user can open it in Obsidian.
  const hubLink = `\n\n→ ${lookup.hubVaultPath.replace(/\.md$/, '')}`;

  return `${resolvedText}${sourcesSection}${hubLink}`;
}

// ─── /mail <question> ────────────────────────────────────────────────────────

/** Text from emails goes out as plain text without previews, so an email cannot add either. */
const MAIL_SEND_OPTIONS = { plain: true, noPreview: true } as const;

async function routeMailCommand(msg: IncomingMessage, deps: MessageRouterDeps): Promise<void> {
  const { searchMail, telegram } = deps;
  if (searchMail === undefined) {
    await telegram.sendMessage(
      msg.chatId,
      'Mail search is not set up: GMAIL_CLIENT_ID and GMAIL_CLIENT_SECRET are missing.',
    );
    return;
  }
  const question = parseMailQuestion(msg.text, msg.replyContext);
  if (!question.ok) {
    await telegram.sendMessage(msg.chatId, question.error);
    return;
  }

  const header = mailHeader(question.value);
  await telegram.sendMessage(msg.chatId, `${header}\n\nSearching…`, MAIL_SEND_OPTIONS);

  // Detached: a search can take minutes and would hold back every other message. It only
  // reads, so one lost to a restart can simply be asked again.
  void searchMail(question.value)
    .catch((thrown: unknown) => {
      // The name only: a message could quote an email.
      const name = thrown instanceof Error ? thrown.name : typeof thrown;
      console.error(`[router] /mail search failed: ${name}`);
      return `${header}\n\nThe search failed unexpectedly (${name}). Try again.`;
    })
    .then((answer) => telegram.sendMessage(msg.chatId, answer, MAIL_SEND_OPTIONS))
    .catch((thrown: unknown) => {
      console.error(
        `[router] /mail answer not delivered to ${msg.chatId}: ${errorMessage(thrown)}`,
      );
      const notice = `${header}\n\nThe search finished, but its answer could not be sent. Ask again.`;
      return telegram.sendMessage(msg.chatId, notice, MAIL_SEND_OPTIONS);
    })
    .catch((thrown: unknown) => {
      console.error(`[router] /mail notice not delivered: ${errorMessage(thrown)}`);
    });
}

// ─── /food ───────────────────────────────────────────────────────────────────

/** Titles come from recipe sites, so they go out as plain text. */
const FOOD_SEND_OPTIONS = { plain: true, noPreview: true } as const;

async function routeFoodCommand(
  msg: IncomingMessage,
  request: Result<FoodRequest, string>,
  { askFood, telegram }: MessageRouterDeps,
): Promise<void> {
  if (!request.ok) {
    await telegram.sendMessage(msg.chatId, request.error, FOOD_SEND_OPTIONS);
    return;
  }
  await telegram.sendMessage(msg.chatId, 'One moment, I am asking nemlig.com…');

  // Detached: it takes up to a few minutes and would hold back every other message. Filling the basket twice is
  // filling it once, so a request lost to a restart can simply be sent again.
  void askFood(request.value)
    .catch((thrown: unknown) => {
      console.error(`[router] /food failed: ${errorMessage(thrown)}`);
      return 'That failed unexpectedly. Send it again; nothing is put into the basket twice.';
    })
    .then((answer) =>
      telegram.sendChunkedMessage(msg.chatId, splitMessage(answer), FOOD_SEND_OPTIONS),
    )
    .catch((thrown: unknown) => {
      console.error(
        `[router] /food answer not delivered to ${msg.chatId}: ${errorMessage(thrown)}`,
      );
    });
}

// ─── /podcast <vault-path> ──────────────────────────────────────────────────

async function routePodcastCommand(msg: IncomingMessage, deps: MessageRouterDeps): Promise<void> {
  const parseResult = parsePodcastCommand(msg.text);

  if (!parseResult.ok) {
    await deps.telegram.sendMessage(msg.chatId, parseResult.error);
    return;
  }

  const { notePath, format, length } = parseResult.value;
  const podcastJobResult = makePodcastJob({
    id: ingressJobId(msg, 'podcast'),
    chatId: msg.chatId,
    notePath,
    audioFormat: audioFormatToCode(format),
    audioLength: audioLengthToCode(length),
    enqueuedAt: new Date().toISOString(),
  });

  if (!podcastJobResult.ok) {
    await deps.telegram.sendMessage(
      msg.chatId,
      `Cannot create podcast job: ${podcastJobResult.error}`,
    );
    return;
  }

  await deps.queues.enqueuePodcast(podcastJobResult.value);
  const formatLabel =
    format === 'deep-dive' ? 'Deep Dive' : format.charAt(0).toUpperCase() + format.slice(1);
  await deps.telegram.sendMessage(
    msg.chatId,
    `Podcast enqueued: "${notePath}"\nFormat: ${formatLabel}\n\nStarting now. This may take up to 15 minutes.`,
  );
}

// ─── /status — operator visibility ───────────────────────────────────────────

function formatUptime(seconds: number): string {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

async function routeStatusCommand(msg: IncomingMessage, deps: MessageRouterDeps): Promise<void> {
  const [chatCounts, scheduledCounts, reminderCounts, researchCounts, podcastCounts] =
    await Promise.all([
      deps.queues.chat.getJobCounts('wait', 'active', 'failed', 'delayed'),
      deps.queues.scheduled.getJobCounts('wait', 'active', 'failed', 'delayed'),
      deps.queues.reminder.getJobCounts('wait', 'active', 'failed', 'delayed'),
      deps.queues.research.getJobCounts('wait', 'active', 'failed', 'delayed'),
      deps.queues.podcast.getJobCounts('wait', 'active', 'failed', 'delayed'),
    ]);

  let redisStatus = 'unreachable';
  try {
    const client = await deps.queues.chat.client;
    const pingStart = Date.now();
    await client.get('reclaw:healthcheck');
    redisStatus = `${Date.now() - pingStart}ms`;
  } catch (err) {
    console.error('[router] /status: redis ping failed:', err);
  }

  const skillCount = deps.getSkillRegistry !== undefined ? deps.getSkillRegistry().size : null;

  const fmtCounts = (c: {
    wait?: number;
    active?: number;
    failed?: number;
    delayed?: number;
  }): string => `${c.wait ?? 0}/${c.active ?? 0}/${c.failed ?? 0}/${c.delayed ?? 0}`;

  const lines = [
    'Reclaw status',
    `Uptime: ${formatUptime(Math.floor(process.uptime()))}`,
    `Redis: ${redisStatus}`,
    ...(skillCount !== null ? [`Skills loaded: ${skillCount}`] : []),
    '',
    'Queues (waiting/active/failed/delayed)',
    `chat       ${fmtCounts(chatCounts)}`,
    `scheduled  ${fmtCounts(scheduledCounts)}`,
    `reminder   ${fmtCounts(reminderCounts)}`,
    `research   ${fmtCounts(researchCounts)}`,
    `podcast    ${fmtCounts(podcastCounts)}`,
  ];

  await deps.telegram.sendMessage(msg.chatId, lines.join('\n'));
}

// ─── /dlq [retry|clear] — dead-letter triage ─────────────────────────────────

async function routeDlqCommand(msg: IncomingMessage, deps: MessageRouterDeps): Promise<void> {
  const parsed = parseDlqCommand(msg.text);
  const reply = parsed.ok
    ? await runDlqCommand(parsed.value, { store: deps.queues.deadLetters, now: () => new Date() })
    : parsed.error;
  await deps.telegram.sendMessage(msg.chatId, reply);
}

// ─── /run <skill-id> — manual skill trigger ──────────────────────────────────

async function routeRunCommand(msg: IncomingMessage, deps: MessageRouterDeps): Promise<void> {
  const skill = resolveRunSkill(msg.text, deps.getSkillRegistry);
  if (!skill.ok) {
    await deps.telegram.sendMessage(msg.chatId, formatRunRejection(skill.error));
    return;
  }

  const runWindow = manualRunWindow(new Date(), skill.value.validityWindowMinutes);
  const scheduledJobResult = makeScheduledJob({
    id: ingressJobId(msg, 'run'),
    skillId: skill.value.id,
    triggeredAt: runWindow.triggeredAt,
    validUntil: runWindow.validUntil,
    trigger: 'manual',
  });

  if (!scheduledJobResult.ok) {
    await deps.telegram.sendMessage(
      msg.chatId,
      `Cannot create manual run: ${scheduledJobResult.error}`,
    );
    return;
  }

  await deps.queues.enqueueScheduled(scheduledJobResult.value);
  await deps.telegram.sendMessage(
    msg.chatId,
    `Triggered "${skill.value.id}" — output will arrive in chat when it completes.`,
  );
}

/** The skill a /run command names. The registry is read only once the command parses. */
function resolveRunSkill(
  text: string,
  getSkillRegistry: (() => SkillRegistry) | undefined,
): Result<SkillConfig, RunRejection> {
  if (getSkillRegistry === undefined) return err({ kind: 'registry-unavailable' });
  const skillId = parseRunCommand(text);
  if (!skillId.ok) return skillId;
  return findRunSkill(getSkillRegistry(), skillId.value);
}
