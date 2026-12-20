import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:fs/promises', () => ({
  default: { readFile: vi.fn().mockResolvedValue(''), unlink: vi.fn() },
}));

import type { ConversationLineage } from '../core/session.js';
import { STOPPED_BEFORE_REPLY, STOPPED_MARKER, parseDraftId } from '../core/turn-stop.js';
import type { ChatJob, ConversationGeneration, ConversationRevision } from '../core/types.js';
import { makeAppConfig } from '../infra/__fixtures__/app-config.js';
import type { AgentOptions, AgentResult, OnStreamChunk } from '../infra/agent-backends/index.js';
import type { SessionStore } from '../infra/session-store.js';
import type { TelegramAdapter } from '../infra/telegram.js';
import { DRAFT_REFRESH_MS, handleChatJob } from './chat-handler.js';
import { createTurnStops } from './turn-stops.js';

// The stoppable chat turn: it streams into a Telegram draft with a stop button,
// and the user's stop press ends it with the partial reply delivered.

const job: ChatJob = {
  kind: 'chat',
  id: 'job-1' as ChatJob['id'],
  userId: 123 as ChatJob['userId'],
  chatId: 456,
  text: 'Hello',
  receivedAt: '2026-12-20T08:00:00Z',
  conversation: {
    generation: 0 as ConversationGeneration,
    revision: 0 as ConversationRevision,
    backend: 'claude',
    sessionId: null,
  },
};

const lineage: ConversationLineage = {
  schemaVersion: 1,
  generation: 0 as ConversationGeneration,
  revision: 0 as ConversationRevision,
  backend: 'claude',
  sessionId: null,
  lastActivityAt: '2026-12-20T08:00:00Z',
};

const sessionStore = (): SessionStore =>
  ({
    getCurrent: vi.fn().mockResolvedValue(lineage),
    advance: vi.fn().mockResolvedValue(lineage),
    commitSession: vi.fn().mockResolvedValue({ kind: 'committed', lineage }),
    saveMessageReference: vi.fn().mockResolvedValue(undefined),
    getMessageReference: vi.fn().mockResolvedValue(null),
  }) as unknown as SessionStore;

const telegram = (sendDraft = vi.fn().mockResolvedValue(undefined)) =>
  ({
    start: vi.fn(),
    stop: vi.fn(),
    sendMessage: vi.fn().mockResolvedValue(42),
    editMessage: vi.fn().mockResolvedValue(undefined),
    sendChunkedMessage: vi.fn().mockResolvedValue([42]),
    onMessage: vi.fn(),
    sendDraft,
    onGenerationStopped: vi.fn(),
  }) satisfies TelegramAdapter;

/** The draft id the handler streamed into (from its first sendDraft call). */
const draftOf = (tg: ReturnType<typeof telegram>) => {
  const id = parseDraftId(tg.sendDraft.mock.calls[0]?.[1]);
  if (id === null) throw new Error('no draft was sent');
  return id;
};

describe('handleChatJob — stoppable draft streaming', () => {
  beforeEach(() => vi.useRealTimers());

  it('streams into a stoppable draft, then delivers the reply as new messages', async () => {
    const tg = telegram();
    const run = vi.fn(async (_o: AgentOptions, onChunk: OnStreamChunk): Promise<AgentResult> => {
      onChunk({ phase: 'text', text: 'the answer' });
      return { ok: true, output: 'the answer', sessionId: null, durationMs: 1 };
    });

    const outcome = await handleChatJob(job, {
      runAgentStreaming: run,
      telegram: tg,
      config: makeAppConfig(),
      sessionStore: sessionStore(),
      turnStops: createTurnStops(),
    });

    expect(tg.sendDraft.mock.calls[0]?.[2]).toBe(''); // "Thinking…" placeholder first
    expect(tg.sendDraft.mock.calls[1]?.[2]).toContain('the answer');
    expect(tg.sendMessage).not.toHaveBeenCalled(); // no status message
    expect(outcome.kind === 'completed' && outcome.telegramOperations).toEqual([
      { kind: 'send', text: 'the answer', format: 'html' },
    ]);
  });

  it('a stop press kills the run and delivers what it wrote, marked stopped', async () => {
    const tg = telegram();
    const stops = createTurnStops();
    let seenSignal: AbortSignal | undefined;
    const run = vi.fn(async (options: AgentOptions): Promise<AgentResult> => {
      seenSignal = options.signal;
      expect(stops.stop(job.chatId, draftOf(tg))).toBe(true); // the user presses stop
      return { ok: true, output: 'half an answer', sessionId: 's-1', durationMs: 1 };
    });

    const outcome = await handleChatJob(job, {
      runAgentStreaming: run,
      telegram: tg,
      config: makeAppConfig(),
      sessionStore: sessionStore(),
      turnStops: stops,
    });

    expect(seenSignal?.aborted).toBe(true);
    expect(outcome).toMatchObject({
      kind: 'completed',
      response: `half an answer\n\n${STOPPED_MARKER}`,
      sessionId: 's-1',
    });
    expect(stops.stop(job.chatId, draftOf(tg))).toBe(false); // unregistered once over
  });

  it('a stopped turn that wrote nothing says so, and runs no fallback', async () => {
    const tg = telegram();
    const stops = createTurnStops();
    const run = vi.fn(async (): Promise<AgentResult> => {
      stops.stop(job.chatId, draftOf(tg));
      return { ok: true, output: '', sessionId: null, durationMs: 1 };
    });

    const outcome = await handleChatJob(job, {
      runAgentStreaming: run,
      telegram: tg,
      config: makeAppConfig({ chatFallback: { backend: 'pi' } }),
      sessionStore: sessionStore(),
      turnStops: stops,
    });

    expect(run).toHaveBeenCalledTimes(1);
    expect(outcome).toMatchObject({ kind: 'completed', response: STOPPED_BEFORE_REPLY });
  });

  it('falls back to the edited status message when Telegram rejects drafts', async () => {
    const tg = telegram(vi.fn().mockRejectedValue(new Error('Bad Request: method not found')));
    const run = vi.fn(
      async (): Promise<AgentResult> => ({
        ok: true,
        output: 'reply',
        sessionId: null,
        durationMs: 1,
      }),
    );

    const outcome = await handleChatJob(job, {
      runAgentStreaming: run,
      telegram: tg,
      config: makeAppConfig(),
      sessionStore: sessionStore(),
      turnStops: createTurnStops(),
    });

    expect(tg.sendMessage).toHaveBeenCalledWith(job.chatId, '<i>…</i>', { html: true });
    expect(outcome.kind === 'completed' && outcome.telegramOperations[0]).toEqual({
      kind: 'edit',
      messageId: 42,
      text: 'reply',
      format: 'html',
    });
  });

  it('refreshes the draft while the agent is quiet, and never after the turn ends', async () => {
    vi.useFakeTimers();
    const tg = telegram();
    let finish!: (r: AgentResult) => void;
    const run = vi.fn(
      () =>
        new Promise<AgentResult>((resolve) => {
          finish = resolve;
        }),
    );

    const pending = handleChatJob(job, {
      runAgentStreaming: run,
      telegram: tg,
      config: makeAppConfig(),
      sessionStore: sessionStore(),
      turnStops: createTurnStops(),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(tg.sendDraft).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(DRAFT_REFRESH_MS * 2);
    expect(tg.sendDraft).toHaveBeenCalledTimes(3); // two refreshes of a quiet draft

    finish({ ok: true, output: 'done', sessionId: null, durationMs: 1 });
    await pending;
    await vi.advanceTimersByTimeAsync(DRAFT_REFRESH_MS * 3);
    expect(tg.sendDraft).toHaveBeenCalledTimes(3);
  });

  it('without turn stops it keeps the old status-message streaming', async () => {
    const tg = telegram();
    await handleChatJob(job, {
      runAgentStreaming: vi.fn(
        async (): Promise<AgentResult> => ({
          ok: true,
          output: 'x',
          sessionId: null,
          durationMs: 1,
        }),
      ),
      telegram: tg,
      config: makeAppConfig(),
      sessionStore: sessionStore(),
    });
    expect(tg.sendDraft).not.toHaveBeenCalled();
    expect(tg.sendMessage).toHaveBeenCalledTimes(1);
  });
});
