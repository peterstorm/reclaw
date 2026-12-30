import { describe, expect, it, vi } from 'vitest';

vi.mock('node:fs/promises', () => ({
  default: { readFile: vi.fn().mockResolvedValue(''), unlink: vi.fn() },
}));

import { fallbackChain } from '../core/__fixtures__/fallback-chain.js';
import type { ConversationLineage } from '../core/session.js';
import {
  STOPPED_BEFORE_REPLY,
  STOPPED_MARKER,
  STOP_BUTTON_TEXT,
  type TurnId,
  parseStopCallback,
} from '../core/turn-stop.js';
import type { ChatJob, ConversationGeneration, ConversationRevision } from '../core/types.js';
import { makeAppConfig } from '../infra/__fixtures__/app-config.js';
import type { AgentOptions, AgentResult, OnStreamChunk } from '../infra/agent-backends/index.js';
import type { SessionStore } from '../infra/session-store.js';
import type { SendOptions, TelegramAdapter } from '../infra/telegram.js';
import { handleChatJob } from './chat-handler.js';
import { createTurnStops } from './turn-stops.js';

// The stoppable chat turn: its status message carries a "⏹ Stop" button whose
// press ends the turn with the partial reply delivered. The reply's final edit
// carries no keyboard, which is what takes the button away.

const STATUS_ID = 42;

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

const sessionStore = (): SessionStore => ({
  getCurrent: vi.fn().mockResolvedValue(lineage),
  advance: vi.fn().mockResolvedValue(lineage),
  commitSession: vi.fn().mockResolvedValue({ kind: 'committed', lineage }),
  saveMessageReference: vi.fn().mockResolvedValue(undefined),
  getMessageReference: vi.fn().mockResolvedValue(null),
});

const telegram = () =>
  ({
    start: vi.fn(),
    stop: vi.fn(),
    sendMessage: vi.fn<TelegramAdapter['sendMessage']>().mockResolvedValue(STATUS_ID),
    editMessage: vi.fn<TelegramAdapter['editMessage']>().mockResolvedValue(undefined),
    sendChunkedMessage: vi.fn().mockResolvedValue([STATUS_ID]),
    onMessage: vi.fn(),
    onStopPressed: vi.fn(),
    onButtonPressed: vi.fn(),
  }) satisfies TelegramAdapter;

type FakeTelegram = ReturnType<typeof telegram>;

/** The turn the status message's stop button names (what a press would send back). */
const turnOf = (tg: FakeTelegram): TurnId => {
  const button = tg.sendMessage.mock.calls[0]?.[2]?.buttons?.[0];
  const turnId = button === undefined ? null : parseStopCallback(button.callbackData);
  if (turnId === null) throw new Error('the status message has no stop button');
  return turnId;
};

const answered = (output: string, sessionId: string | null = null): AgentResult => ({
  ok: true,
  output,
  sessionId,
  durationMs: 1,
});

const depsFor = (
  tg: FakeTelegram,
  run: (o: AgentOptions, c: OnStreamChunk) => Promise<AgentResult>,
) => ({
  runAgentStreaming: vi.fn(run),
  telegram: tg,
  config: makeAppConfig(),
  sessionStore: sessionStore(),
  turnStops: createTurnStops(),
});

describe('handleChatJob — the stop button', () => {
  it('sends the status message with a stop button and keeps it on every preview edit', async () => {
    const tg = telegram();
    const deps = depsFor(tg, async (_o, onChunk) => {
      onChunk({ phase: 'text', text: 'the answer' });
      return answered('the answer');
    });

    const outcome = await handleChatJob(job, deps);

    const [chatId, text, options] = tg.sendMessage.mock.calls[0] ?? [];
    expect([chatId, text, options?.html]).toEqual([job.chatId, '<i>…</i>', true]);
    expect(options?.buttons).toEqual([
      { text: STOP_BUTTON_TEXT, callbackData: `stop:${turnOf(tg)}` },
    ]);
    expect(tg.editMessage).toHaveBeenCalled();
    for (const [, messageId, , editOptions] of tg.editMessage.mock.calls) {
      expect(messageId).toBe(STATUS_ID);
      expect(editOptions?.buttons).toEqual(options?.buttons);
    }
    // The reply replaces the status through a delivery edit, which carries no keyboard.
    expect(outcome.kind === 'completed' && outcome.telegramOperations).toEqual([
      { kind: 'edit', messageId: STATUS_ID, text: 'the answer', format: 'html' },
    ]);
  });

  it('a press kills the run and delivers what it wrote, marked stopped', async () => {
    const tg = telegram();
    let seenSignal: AbortSignal | undefined;
    const deps = depsFor(tg, async (options) => {
      seenSignal = options.signal;
      expect(deps.turnStops.stop(job.chatId, turnOf(tg))).toBe(true); // the user presses stop
      return answered('half an answer', 's-1');
    });

    const outcome = await handleChatJob(job, deps);

    expect(seenSignal?.aborted).toBe(true);
    expect(outcome).toMatchObject({
      kind: 'completed',
      response: `half an answer\n\n${STOPPED_MARKER}`,
      sessionId: 's-1',
    });
    expect(deps.turnStops.stop(job.chatId, turnOf(tg))).toBe(false); // unregistered once over
  });

  it('a press names its chat: the same turn id in another chat stops nothing', async () => {
    const tg = telegram();
    const deps = depsFor(tg, async (options) => {
      expect(deps.turnStops.stop(job.chatId + 1, turnOf(tg))).toBe(false);
      expect(options.signal?.aborted).toBe(false);
      return answered('full answer');
    });

    expect(await handleChatJob(job, deps)).toMatchObject({ response: 'full answer' });
  });

  it('a stopped turn that wrote nothing says so, and runs no fallback', async () => {
    const tg = telegram();
    const deps = {
      ...depsFor(tg, async () => {
        deps.turnStops.stop(job.chatId, turnOf(tg));
        return answered('');
      }),
      config: makeAppConfig({ chatFallback: fallbackChain({ backend: 'pi' }) }),
    };

    const outcome = await handleChatJob(job, deps);

    expect(deps.runAgentStreaming).toHaveBeenCalledTimes(1);
    expect(outcome).toMatchObject({ kind: 'completed', response: STOPPED_BEFORE_REPLY });
  });

  it('a failed turn takes the button off its stale status message', async () => {
    const tg = telegram();
    const deps = depsFor(tg, async (_o, onChunk) => {
      onChunk({ phase: 'text', text: 'partial' });
      return { ok: false, failure: { kind: 'timeout', backend: 'claude', timeoutMs: 1 } };
    });

    const outcome = await handleChatJob(job, deps);

    expect(outcome.kind).toBe('failed');
    const last = tg.editMessage.mock.calls.at(-1);
    expect(last?.[1]).toBe(STATUS_ID);
    expect(last?.[2]).toContain('partial'); // the preview it last showed stays
    expect(last?.[3]).toEqual({ html: true, buttons: [] } satisfies SendOptions);
    expect(deps.turnStops.stop(job.chatId, turnOf(tg))).toBe(false);
  });

  it('a thrown run also takes the button off, and the error still propagates', async () => {
    const tg = telegram();
    const deps = depsFor(tg, async () => {
      throw new Error('spawn failed');
    });

    await expect(handleChatJob(job, deps)).rejects.toThrow('spawn failed');
    expect(tg.editMessage.mock.calls.at(-1)?.[3]).toEqual({ html: true, buttons: [] });
    expect(deps.turnStops.stop(job.chatId, turnOf(tg))).toBe(false);
  });

  it('without turn stops the status message has no button', async () => {
    const tg = telegram();
    const { turnStops: _none, ...deps } = depsFor(tg, async () => answered('x'));

    await handleChatJob(job, deps);

    expect(tg.sendMessage).toHaveBeenCalledTimes(1);
    expect(tg.sendMessage.mock.calls[0]?.[2]?.buttons).toEqual([]);
  });
});
