import { randomInt } from 'node:crypto';
import fs from 'node:fs/promises';
import type { TelegramDeliveryOperation } from '../core/activity.js';
import {
  type AgentFailure,
  agentFailurePolicy,
  formatAgentFailure,
} from '../core/agent-failure.js';
import { chatFallbackNotice, withFallbackNotice } from '../core/backend-fallback.js';
import { selectExecutionConversation } from '../core/chat-conversation.js';
import { markdownToTelegramHtml } from '../core/markdown-to-telegram.js';
import { splitHtml } from '../core/message-splitter.js';
import {
  type AgentTarget,
  bareTarget,
  describeTarget,
  requestedModel,
} from '../core/model-selection.js';
import { getAllowedTools } from '../core/permissions.js';
import { buildChatPrompt, personalityInstructions } from '../core/prompt-builder.js';
import { type StreamState, createStreamState, processChunk } from '../core/stream-state.js';
import {
  MAX_TURN_ID,
  STOP_BUTTON_TEXT,
  type TurnId,
  stopCallbackData,
  stoppedReply,
  turnIdFrom,
} from '../core/turn-stop.js';
import {
  type AgentBackendName,
  type AgentSessionId,
  type ChatJob,
  type ConversationTarget,
  chatJobSourcePaths,
  makeAgentSessionId,
} from '../core/types.js';
import type {
  AgentOptions,
  AgentResult,
  OnStreamChunk,
  StreamChunk,
} from '../infra/agent-backends/index.js';
import type { AppConfig } from '../infra/config.js';
import type { SessionStore } from '../infra/session-store.js';
import type { InlineButton, TelegramAdapter } from '../infra/telegram.js';
import { runWithFallback } from './fallback-run.js';
import type { RunningTurn, TurnStops } from './turn-stops.js';

// ─── Types ────────────────────────────────────────────────────────────────────

export type ChatDeps = {
  readonly runAgentStreaming: (
    options: AgentOptions,
    onChunk: OnStreamChunk,
  ) => Promise<AgentResult>;
  readonly telegram: TelegramAdapter;
  readonly config: AppConfig;
  readonly sessionStore: SessionStore;
  /**
   * Where a turn registers so a press of its stop button can end it. Present:
   * the status message carries a "⏹ Stop" button until the reply replaces it.
   * Absent: the turn cannot be stopped.
   */
  readonly turnStops?: TurnStops;
};

export type ChatActivityOutcome =
  | {
      readonly kind: 'completed';
      readonly response: string;
      readonly sessionId: AgentSessionId | null;
      readonly conversationGeneration: ChatJob['conversation']['generation'];
      readonly conversationRevision: ChatJob['conversation']['revision'];
      /** The backend the turn executed against: the commit's CAS coordinate. */
      readonly conversationBackend: ChatJob['conversation']['backend'];
      /** The backend whose session answered: the conversation's own, or its chat fallback. */
      readonly sessionBackend: AgentBackendName;
      readonly telegramOperations: readonly TelegramDeliveryOperation[];
      readonly sourcePaths: readonly string[];
      /** Settles best-effort status edits after ActivityResult persistence. */
      readonly drainPreviews: () => Promise<void>;
    }
  | { readonly kind: 'failed'; readonly failure: AgentFailure };

// ─── Completion planning (pure) ──────────────────────────────────────────────

/**
 * Build immutable final Telegram effects after the agent has completed.
 *
 * The response's first chunk edits the status message; the remaining chunks are
 * sends. Thinking is never delivered — it streamed as bounded status edits and
 * its content stops here, so a long agentic turn cannot flood Telegram with
 * per-block messages.
 */
export function planChatTelegramCompletion(
  statusMsgId: number | null,
  output: string,
): readonly TelegramDeliveryOperation[] {
  const chunks = splitHtml(markdownToTelegramHtml(output));
  return chunks.map(
    (text, index): TelegramDeliveryOperation =>
      index === 0 && statusMsgId !== null
        ? { kind: 'edit', messageId: statusMsgId, text, format: 'html' }
        : { kind: 'send', text, format: 'html' },
  );
}

// ─── Handler (imperative shell) ───────────────────────────────────────────────

/**
 * Process a chat job end-to-end with multi-turn session support and live status.
 *
 * One status message per turn: sent before the agent runs, edited with a
 * compact tail preview while streaming (throttled by the pure processChunk),
 * and edited into the response's first chunk on completion. Thinking content
 * is never sent to Telegram as its own message.
 *
 * FR-002: Route messages to AI engine and return response.
 * FR-009: Personality/instructions file shaping agent behavior.
 * FR-011: Apply 'chat' permission profile.
 * FR-012: On failure, the worker's dead-letter handler sends the user-friendly
 *         message — the handler stays silent to avoid duplicate "Sorry" sends.
 * FR-016: Timeout enforced by runAgentStreaming.
 */
export async function handleChatJob(job: ChatJob, deps: ChatDeps): Promise<ChatActivityOutcome> {
  const instructions = personalityInstructions(await loadPersonality(deps.config.personalityPath));
  const conversation = selectExecutionConversation({
    current: await deps.sessionStore.getCurrent(job.chatId),
    captured: job.conversation,
  });
  const { turn, status } = await openChatTurn(job, deps);

  let run: ChatRun;
  try {
    run = await runChatTurn(job, deps, instructions, conversation, status, turn?.running.signal);
  } catch (err) {
    turn?.running.end();
    await status.retire();
    throw err;
  }
  turn?.running.end();
  const { result, sessionBackend, notice } = run;

  // FR-012: the user-facing error is sent by the worker's dead-letter handler
  // after the final retry attempt — see formatDeadLetterMessage. Sending here
  // would produce one duplicate "Sorry" message per BullMQ retry attempt. The
  // stale status message stays (it is untracked, never persisted), but loses
  // its stop button: there is nothing left to stop.
  if (!result.ok) {
    await status.retire();
    return { kind: 'failed', failure: result.failure };
  }

  // Session commit, delivery, Cortex extraction, and source-file cleanup are
  // persisted by the worker as independently retryable delivery items (ADR-0009).
  const stopped = turn?.running.signal.aborted === true;
  const response = withFallbackNotice(
    notice,
    stopped ? stoppedReply(result.output) : result.output,
  );
  return {
    kind: 'completed',
    response,
    sessionId: sessionLineageOf(result.sessionId, job.chatId),
    conversationGeneration: conversation.generation,
    conversationRevision: conversation.revision,
    conversationBackend: conversation.backend,
    sessionBackend,
    telegramOperations: planChatTelegramCompletion(status.messageId, response),
    sourcePaths: chatJobSourcePaths(job),
    drainPreviews: status.drain,
  };
}

/** FR-009: the personality file shapes behavior; a read error falls back to none. */
async function loadPersonality(personalityPath: string): Promise<string> {
  try {
    return await fs.readFile(personalityPath, 'utf-8');
  } catch (error) {
    console.warn(
      `[chat] Personality unavailable at ${personalityPath}; continuing without it:`,
      error instanceof Error ? error.message : error,
    );
    return '';
  }
}

/** The status message's first text, before any preview has streamed. */
const STATUS_PLACEHOLDER = '<i>…</i>';

/** Send the live status message; null means the turn continues without streaming. */
async function sendStatusMessage(
  chatId: number,
  telegram: TelegramAdapter,
  buttons: readonly InlineButton[],
): Promise<number | null> {
  try {
    return await telegram.sendMessage(chatId, STATUS_PLACEHOLDER, { html: true, buttons });
  } catch (err) {
    console.warn(
      `[chat] Failed to send status message for chatId=${chatId}:`,
      err instanceof Error ? err.message : err,
    );
    // Completion falls back to all-send operations.
    return null;
  }
}

type StatusStream = {
  /** The status message the reply's first chunk replaces; null when it could not be sent. */
  readonly messageId: number | null;
  readonly onChunk: OnStreamChunk;
  /** Restart the throttle so a retry re-streams against a fresh clock. */
  readonly restart: () => void;
  /** Settle every best-effort status edit issued so far. */
  readonly drain: () => Promise<void>;
  /** The turn failed: settle the edits, then take the stop button off the stale status. */
  readonly retire: () => Promise<void>;
};

/** A stoppable turn: its id (named by its stop button) and its registration. */
type StoppableTurn = { readonly turnId: TurnId; readonly running: RunningTurn };

function beginTurn(chatId: number, turnStops: TurnStops | undefined): StoppableTurn | null {
  if (turnStops === undefined) return null;
  const turnId = turnIdFrom(randomInt(1, MAX_TURN_ID + 1));
  return { turnId, running: turnStops.begin(chatId, turnId) };
}

/** Register a stoppable turn and open the status stream it will edit while it runs. */
async function openChatTurn(
  job: ChatJob,
  deps: ChatDeps,
): Promise<{ readonly turn: StoppableTurn | null; readonly status: StatusStream }> {
  const turn = beginTurn(job.chatId, deps.turnStops);
  const buttons = turn === null ? [] : [stopButton(turn.turnId)];
  const status = createStatusStream(
    job.chatId,
    deps.telegram,
    await sendStatusMessage(job.chatId, deps.telegram, buttons),
    buttons,
  );
  return { turn, status };
}

function stopButton(turnId: TurnId): InlineButton {
  return { text: STOP_BUTTON_TEXT, callbackData: stopCallbackData(turnId) };
}

/**
 * Stream state (pure processChunk) + status edits (shell). The status message is
 * the only tracked Telegram message; the worker persists ActivityResult before
 * draining these best-effort edits. Every edit repeats `buttons`: an edit
 * without them removes the keyboard, which is how the final reply drops it.
 */
function createStatusStream(
  chatId: number,
  telegram: TelegramAdapter,
  statusMsgId: number | null,
  buttons: readonly InlineButton[],
): StatusStream {
  let stream: StreamState = createStreamState();
  let shownHtml = STATUS_PLACEHOLDER;
  const pendingEffects: Promise<unknown>[] = [];

  const edit = (messageId: number, html: string, keyboard: readonly InlineButton[]): void => {
    pendingEffects.push(
      telegram
        .editMessage(chatId, messageId, html, { html: true, buttons: keyboard })
        .catch((error) => {
          console.warn(
            `[chat] Status edit failed for chatId=${chatId}:`,
            error instanceof Error ? error.message : error,
          );
        }),
    );
  };
  const drain = async (): Promise<void> => {
    await Promise.all(pendingEffects);
  };

  return {
    messageId: statusMsgId,
    onChunk: (chunk: StreamChunk): void => {
      if (statusMsgId === null) return;
      const { state: nextState, effects } = processChunk(stream, chunk, { nowMs: Date.now() });
      stream = nextState;
      for (const effect of effects) {
        shownHtml = `<i>${effect.preview}</i>`;
        edit(statusMsgId, shownHtml, buttons);
      }
    },
    restart: () => {
      stream = createStreamState();
    },
    // Status edits settle after the ActivityResult is persisted (drainPreviews).
    drain,
    retire: async () => {
      await drain();
      if (statusMsgId === null || buttons.length === 0) return;
      edit(statusMsgId, shownHtml, []);
      await drain();
    },
  };
}

/**
 * FR-011 chat permission profile; FR-016 timeout is enforced by runAgentStreaming.
 * FR-009: the personality rides in the system prompt on every turn, resumed or
 * not. Pi rebuilds its system prompt per run, so a resumed Pi turn would lose it
 * otherwise; Claude reuses its conversation snapshot, so passing it is harmless.
 */
const chatAgentOptions = (
  config: AppConfig,
  target: AgentTarget,
  job: ChatJob,
  instructions: string | undefined,
  resumeSessionId: string | undefined,
  signal: AbortSignal | undefined,
): AgentOptions => {
  const modelSelection = requestedModel(target);
  return {
    prompt: buildChatPrompt(
      job.text,
      job.imagePaths,
      job.documentPaths,
      job.replyContext,
      job.storedUploads,
    ),
    cwd: config.workspacePath,
    allowedTools: getAllowedTools('chat'),
    timeoutMs: config.chatTimeoutMs,
    ...(resumeSessionId ? { resumeSessionId } : {}),
    ...(instructions ? { appendSystemPrompt: instructions } : {}),
    backend: target.backend,
    ...(modelSelection !== undefined ? { modelSelection } : {}),
    ...(signal !== undefined ? { signal } : {}),
  };
};

/** The run that answered a chat turn, the backend whose session it is, and the fallback notice. */
type ChatRun = {
  readonly result: AgentResult;
  readonly sessionBackend: AgentBackendName;
  readonly notice: string | null;
};

/**
 * Run the turn on its conversation, then along the configured chat fallback while the target
 * tried cannot serve. Task failures (timeouts, agent errors) are kept: they would most likely
 * repeat elsewhere. A fallback on the conversation's own backend (another model or provider)
 * resumes the session; one on another backend starts fresh, because a session cannot cross
 * backends.
 */
async function runChatTurn(
  job: ChatJob,
  deps: ChatDeps,
  instructions: string | undefined,
  conversation: ConversationTarget,
  status: StatusStream,
  signal: AbortSignal | undefined,
): Promise<ChatRun> {
  const { result, target, primaryFailure } = await runWithFallback({
    primary: bareTarget(conversation.backend),
    chain: deps.config.chatFallback,
    defaults: { piProvider: deps.config.piProvider },
    run: (candidate) => {
      const resumeSessionId =
        candidate.backend === conversation.backend ? conversation.sessionId : null;
      status.restart();
      return runOnTarget(job, deps, instructions, candidate, resumeSessionId, status, signal);
    },
    label: `[chat] chatId=${job.chatId}`,
    // A stopped turn is over: no fallback run.
    cancelled: () => signal?.aborted === true,
  });
  const wasResuming = conversation.sessionId !== null;
  return {
    result,
    sessionBackend: target.backend,
    notice:
      primaryFailure === null
        ? null
        : chatFallbackNotice(primaryFailure, target, conversation.backend, wasResuming),
  };
}

/**
 * Run the agent on one target. A resumed run is retried fresh only when the
 * typed failure proves the persisted session itself is unusable; provider and
 * transport failures retain lineage and are left to the chat fallback, or to
 * BullMQ, rather than causing duplicate fresh execution.
 */
async function runOnTarget(
  job: ChatJob,
  deps: ChatDeps,
  instructions: string | undefined,
  target: AgentTarget,
  resumeSessionId: AgentSessionId | null,
  status: StatusStream,
  signal: AbortSignal | undefined,
): Promise<AgentResult> {
  const isResuming = resumeSessionId !== null;
  console.info(
    `[chat] Running ${describeTarget(target)} for chatId=${job.chatId} resume=${isResuming}`,
  );
  const result = await deps.runAgentStreaming(
    chatAgentOptions(deps.config, target, job, instructions, resumeSessionId ?? undefined, signal),
    status.onChunk,
  );
  logFinished(target.backend, job.chatId, result);

  if (
    result.ok ||
    !isResuming ||
    signal?.aborted ||
    !agentFailurePolicy(result.failure).mayRetryWithoutSession
  ) {
    return result;
  }
  console.info(`[chat] Invalid session for chatId=${job.chatId}, retrying fresh`);
  status.restart();
  return deps.runAgentStreaming(
    chatAgentOptions(deps.config, target, job, instructions, undefined, signal),
    status.onChunk,
  );
}

function logFinished(backend: AgentBackendName, chatId: number, result: AgentResult): void {
  console.info(
    `[chat] ${backend} finished for chatId=${chatId} ok=${result.ok}${result.ok ? ` duration=${result.durationMs}ms` : ` error=${formatAgentFailure(result.failure)}`}`,
  );
}

/** A malformed backend session id drops session lineage instead of failing the turn. */
function sessionLineageOf(rawSessionId: string | null, chatId: number): AgentSessionId | null {
  if (rawSessionId === null) return null;
  const parsed = makeAgentSessionId(rawSessionId);
  if (parsed.ok) return parsed.value;
  console.warn(
    `[chat] Backend returned a malformed session id for chatId=${chatId}; continuing without session lineage:`,
    parsed.error,
  );
  return null;
}
