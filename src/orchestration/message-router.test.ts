import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeDeadLetterStore, rawScheduled } from '../core/__fixtures__/dead-letter.js';
import { contactsMessage, parseContacts } from '../core/dotslash-contacts.js';
import {
  type ConversationGeneration,
  type ConversationRevision,
  type SkillConfig,
  makeSkillId,
  makeTelegramUpdateId,
  skillRegistryFromList,
} from '../core/types.js';
import type { PowerCommand } from '../core/workstation-power.js';
import { fakeQueueOperations } from '../infra/__fixtures__/queue-operations.js';
import { fakeTelegram } from '../infra/__fixtures__/telegram.js';
import type { NotebookLMAdapter } from '../infra/notebooklm-client.js';
import type { Queues } from '../infra/queue.js';
import type { QuotaTracker } from '../infra/quota-tracker.js';
import type { SessionStore } from '../infra/session-store.js';
import type { TelegramAdapter } from '../infra/telegram.js';
import { type IncomingMessage, type MessageRouterDeps, routeMessage } from './message-router.js';

// ─── Fixtures ────────────────────────────────────────────────────────────────

const updateIdResult = makeTelegramUpdateId(1001);
if (!updateIdResult.ok) throw new Error(updateIdResult.error);

const makeMsg = (overrides: Partial<IncomingMessage> = {}): IncomingMessage => ({
  updateId: updateIdResult.value,
  userId: 123,
  chatId: 456,
  text: 'Hello, world!',
  ...overrides,
});

const makeTelegram = (): TelegramAdapter =>
  fakeTelegram({ sendChunkedMessage: vi.fn().mockResolvedValue([]) });

const makeSessionStore = (): SessionStore & {
  getCurrent: ReturnType<typeof vi.fn>;
  advance: ReturnType<typeof vi.fn>;
  commitSession: ReturnType<typeof vi.fn>;
  saveMessageReference: ReturnType<typeof vi.fn>;
  getMessageReference: ReturnType<typeof vi.fn>;
} => {
  const current = {
    schemaVersion: 1 as const,
    generation: 0 as ConversationGeneration,
    revision: 0 as ConversationRevision,
    backend: 'pi' as const,
    sessionId: null,
    lastActivityAt: '2026-08-14T10:00:00.000Z',
  };
  return {
    getCurrent: vi.fn().mockResolvedValue(current),
    advance: vi.fn().mockResolvedValue({
      ...current,
      generation: 1 as ConversationGeneration,
    }),
    commitSession: vi.fn(),
    saveMessageReference: vi.fn(),
    getMessageReference: vi.fn().mockResolvedValue(null),
  };
};

const makeQueues = (): Queues => ({
  chat: {} as Queues['chat'],
  scheduled: {} as Queues['scheduled'],
  reminder: {} as Queues['reminder'],
  research: {} as Queues['research'],
  podcast: {} as Queues['podcast'],
  delivery: {} as Queues['delivery'],
  ...fakeQueueOperations(),
});

const makeQuotaTracker = (): QuotaTracker => ({
  increment: vi.fn().mockResolvedValue(undefined),
  getRemaining: vi.fn().mockResolvedValue(50),
  hasQuota: vi.fn().mockResolvedValue(true),
  getUsed: vi.fn().mockResolvedValue(0),
});

const makeDeps = (overrides: Partial<MessageRouterDeps> = {}): MessageRouterDeps => ({
  telegram: makeTelegram(),
  sessionStore: makeSessionStore(),
  queues: makeQueues(),
  quotaTracker: makeQuotaTracker(),
  agentBackend: 'pi',
  askFood: vi.fn().mockResolvedValue('answer'),
  showTmux: vi.fn().mockResolvedValue(undefined),
  handlePower: vi.fn().mockResolvedValue(undefined),
  handlePrs: vi.fn().mockResolvedValue(undefined),
  handleBank: vi.fn().mockResolvedValue(undefined),
  ...overrides,
});

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('routeMessage', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  describe('invalid userId', () => {
    it('logs error and does nothing for invalid userId', () => {
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const deps = makeDeps();

      routeMessage(makeMsg({ userId: -1 }), deps);

      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid userId'));
      expect(deps.queues.enqueueChat).not.toHaveBeenCalled();
    });
  });

  describe('/new command', () => {
    it('idempotently advances the conversation generation and sends confirmation', async () => {
      const deps = makeDeps();
      await routeMessage(makeMsg({ text: '/new' }), deps);

      expect(deps.sessionStore.advance).toHaveBeenCalledWith(
        456,
        'telegram:1001:chat',
        { kind: 'fresh', backend: 'pi' },
        expect.any(String),
      );
      expect(deps.telegram.sendMessage).toHaveBeenCalledWith(
        456,
        expect.stringContaining('fresh generation'),
      );
    });
  });

  describe('/remind commands', () => {
    it('lists recurring reminders when empty', async () => {
      const deps = makeDeps();
      routeMessage(makeMsg({ text: '/remind list' }), deps);

      await vi.waitFor(() => {
        expect(deps.queues.listRecurringReminders).toHaveBeenCalled();
      });
      expect(deps.telegram.sendMessage).toHaveBeenCalledWith(456, 'No active recurring reminders.');
    });

    it('lists recurring reminders for this chat', async () => {
      const deps = makeDeps();
      (deps.queues.listRecurringReminders as ReturnType<typeof vi.fn>).mockResolvedValue([
        {
          schedulerId: 'recur:123:abc',
          text: 'drink water',
          schedule: { kind: 'interval', intervalMs: 7_200_000 },
          chatId: 456,
        },
      ]);

      routeMessage(makeMsg({ text: '/remind list' }), deps);

      await vi.waitFor(() => {
        expect(deps.telegram.sendMessage).toHaveBeenCalledWith(
          456,
          expect.stringContaining('drink water'),
        );
      });
    });

    it('cancels a recurring reminder', async () => {
      const deps = makeDeps();
      routeMessage(makeMsg({ text: '/remind cancel recur:123:abc' }), deps);

      await vi.waitFor(() => {
        expect(deps.queues.cancelRecurringReminder).toHaveBeenCalledWith('recur:123:abc');
      });
      expect(deps.telegram.sendMessage).toHaveBeenCalledWith(
        456,
        expect.stringContaining('Cancelled'),
      );
    });

    it('enqueues one-shot reminder with a stable update-derived identity', async () => {
      const deps = makeDeps();
      await routeMessage(makeMsg({ text: '/remind 30m water the plants' }), deps);

      expect(deps.queues.enqueueReminder).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'telegram:1001:reminder' }),
      );
      expect(deps.telegram.sendMessage).toHaveBeenCalledWith(
        456,
        expect.stringContaining("I'll remind you in"),
      );
    });

    it('sends error for invalid remind command', async () => {
      const deps = makeDeps();
      routeMessage(makeMsg({ text: '/remind' }), deps);

      await vi.waitFor(() => {
        expect(deps.telegram.sendMessage).toHaveBeenCalledWith(
          456,
          expect.stringContaining('Usage'),
        );
      });
      expect(deps.queues.enqueueReminder).not.toHaveBeenCalled();
    });

    it('enqueues an interval reminder under the recurring identity and confirms', async () => {
      const deps = makeDeps();
      await routeMessage(makeMsg({ text: '/remind every 2h water' }), deps);

      expect(deps.queues.enqueueRecurringReminder).toHaveBeenCalledWith({
        kind: 'recurring-reminder',
        id: 'telegram:1001:recurring',
        chatId: 456,
        text: 'water',
        createdAt: expect.any(String),
        schedule: { kind: 'interval', intervalMs: 7_200_000 },
        schedulerId: 'telegram:1001:recurring',
      });
      expect(deps.queues.enqueueReminder).not.toHaveBeenCalled();
      expect(deps.telegram.sendMessage).toHaveBeenCalledWith(
        456,
        "Got it — I'll remind you every 2h to: water",
      );
    });

    it('enqueues a cron reminder with its pattern and confirms with its description', async () => {
      const deps = makeDeps();
      await routeMessage(makeMsg({ text: '/remind every Sunday at noon water' }), deps);

      expect(deps.queues.enqueueRecurringReminder).toHaveBeenCalledWith(
        expect.objectContaining({
          schedule: {
            kind: 'cron',
            cronPattern: '0 12 * * 0',
            cronDescription: 'every Sunday at 12:00',
          },
          text: 'water',
        }),
      );
      expect(deps.telegram.sendMessage).toHaveBeenCalledWith(
        456,
        "Got it — I'll remind you every Sunday at 12:00 to: water",
      );
    });

    it('sends the recurring job error and enqueues nothing when the job is invalid', async () => {
      const deps = makeDeps();
      await routeMessage(makeMsg({ chatId: 4.5, text: '/remind every 2h water' }), deps);

      expect(deps.telegram.sendMessage).toHaveBeenCalledTimes(1);
      expect(deps.telegram.sendMessage).toHaveBeenCalledWith(
        4.5,
        'Cannot create recurring reminder: chatId must be an integer, got: 4.5',
      );
      expect(deps.queues.enqueueRecurringReminder).not.toHaveBeenCalled();
      expect(deps.queues.enqueueReminder).not.toHaveBeenCalled();
    });

    it('sends the one-shot job error and enqueues nothing when the job is invalid', async () => {
      const deps = makeDeps();
      await routeMessage(makeMsg({ chatId: 4.5, text: '/remind 30m stretch' }), deps);

      expect(deps.telegram.sendMessage).toHaveBeenCalledTimes(1);
      expect(deps.telegram.sendMessage).toHaveBeenCalledWith(
        4.5,
        'Cannot create reminder: chatId must be an integer, got: 4.5',
      );
      expect(deps.queues.enqueueReminder).not.toHaveBeenCalled();
      expect(deps.queues.enqueueRecurringReminder).not.toHaveBeenCalled();
    });
  });

  describe('/run command', () => {
    const skill = (id: string, validityWindowMinutes = 30): SkillConfig => {
      const skillId = makeSkillId(id);
      if (!skillId.ok) throw new Error(skillId.error);
      return {
        id: skillId.value,
        name: id,
        schedule: null,
        promptTemplate: 'Do it.',
        permissionProfile: 'scheduled',
        validityWindowMinutes,
        environment: [],
        dependsOn: null,
      };
    };
    const withSkills = (...skills: readonly SkillConfig[]): MessageRouterDeps =>
      makeDeps({ getSkillRegistry: () => skillRegistryFromList(skills) });

    const expectRunReply = async (
      deps: MessageRouterDeps,
      text: string,
      reply: string,
    ): Promise<void> => {
      await routeMessage(makeMsg({ text }), deps);
      expect(deps.telegram.sendMessage).toHaveBeenCalledTimes(1);
      expect(deps.telegram.sendMessage).toHaveBeenCalledWith(456, reply);
      expect(deps.queues.enqueueScheduled).not.toHaveBeenCalled();
    };

    it('routes /run <skill> to enqueueScheduled with validUntil = triggeredAt + validityWindowMinutes and triggeredAt at whole seconds', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-11-18T07:30:15.987Z'));
      try {
        const deps = withSkills(skill('morning-brief', 45), skill('other'));
        await routeMessage(makeMsg({ text: '/run morning-brief' }), deps);

        expect(deps.queues.enqueueScheduled).toHaveBeenCalledWith({
          kind: 'scheduled',
          id: 'telegram:1001:run',
          skillId: 'morning-brief',
          triggeredAt: '2026-11-18T07:30:15.000Z',
          validUntil: '2026-11-18T08:15:15.000Z',
          trigger: 'manual',
        });
        expect(deps.telegram.sendMessage).toHaveBeenCalledWith(
          456,
          'Triggered "morning-brief" — output will arrive in chat when it completes.',
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('replies that /run is disabled when no skill registry is wired', async () => {
      await expectRunReply(
        makeDeps(),
        '/run morning-brief',
        'Skill registry not available — /run is disabled.',
      );
    });

    it('replies with usage when no skill id is given', async () => {
      await expectRunReply(
        withSkills(skill('a')),
        '/run',
        'Usage: /run <skill-id>\nUse /status to see how many skills are loaded; check workspace/skills/ for IDs.',
      );
    });

    it('rejects an invalid skill id', async () => {
      await expectRunReply(
        withSkills(skill('a')),
        '/run a/b',
        'Invalid skill id "a/b": SkillId must not contain path separators: a/b',
      );
    });

    it('rejects an unknown skill and lists the first 20 known ones', async () => {
      const skills = Array.from({ length: 25 }, (_, i) => skill(`s${i}`));
      const known = skills
        .slice(0, 20)
        .map((s) => s.id)
        .join(', ');
      await expectRunReply(
        withSkills(...skills),
        '/run nope',
        `Unknown skill "nope". Known: ${known}`,
      );
    });
  });

  describe('/dlq command', () => {
    const stale = {
      triggeredAt: '2026-01-01T09:00:00.000Z',
      validUntil: '2026-01-01T10:00:00.000Z',
    };

    it('replies with the triage of the scheduled failed set', async () => {
      const deadLetters = fakeDeadLetterStore([rawScheduled('s1', 'learn-recall', stale, '429')]);
      const deps = makeDeps({ queues: { ...makeQueues(), deadLetters } });
      await routeMessage(makeMsg({ text: '/dlq' }), deps);

      expect(deps.telegram.sendMessage).toHaveBeenCalledWith(
        456,
        expect.stringContaining('• learn-recall — 0 fresh, 1 stale'),
      );
      expect(deadLetters.failedIds()).toEqual(['s1']);
    });

    it('routes /dlq clear to removal of stale jobs', async () => {
      const deadLetters = fakeDeadLetterStore([rawScheduled('s1', 'learn-recall', stale)]);
      const deps = makeDeps({ queues: { ...makeQueues(), deadLetters } });
      await routeMessage(makeMsg({ text: '/dlq clear' }), deps);

      expect(deadLetters.removed).toEqual(['s1']);
      expect(deps.telegram.sendMessage).toHaveBeenCalledWith(
        456,
        'Cleared 1 stale/unreadable job.',
      );
    });

    it('answers an unknown action with usage and touches nothing', async () => {
      const deadLetters = fakeDeadLetterStore([rawScheduled('s1', 'learn-recall', stale)]);
      const deps = makeDeps({ queues: { ...makeQueues(), deadLetters } });
      await routeMessage(makeMsg({ text: '/dlq purge' }), deps);

      expect(deps.telegram.sendMessage).toHaveBeenCalledWith(
        456,
        expect.stringContaining('/dlq retry — Retry every fresh failed job'),
      );
      expect(deadLetters.removed).toEqual([]);
      expect(deadLetters.retried).toEqual([]);
    });

    it('leaves text that only starts with "/dlq" to chat', async () => {
      const deps = makeDeps();
      await routeMessage(makeMsg({ text: '/dlqx please' }), deps);
      expect(deps.queues.enqueueChat).toHaveBeenCalled();
    });

    it('lists /dlq in /help', async () => {
      const deps = makeDeps();
      await routeMessage(makeMsg({ text: '/help' }), deps);
      expect(deps.telegram.sendMessage).toHaveBeenCalledWith(
        456,
        expect.stringContaining('/dlq retry'),
      );
    });
  });

  describe('/research-status command', () => {
    it('sends "no jobs" message when idle', async () => {
      const deps = makeDeps();
      routeMessage(makeMsg({ text: '/research-status' }), deps);

      await vi.waitFor(() => {
        expect(deps.queues.getResearchStatus).toHaveBeenCalled();
      });
      expect(deps.telegram.sendMessage).toHaveBeenCalledWith(
        456,
        'No research jobs running or queued.',
      );
    });

    it('reports active research job', async () => {
      const deps = makeDeps();
      (deps.queues.getResearchStatus as ReturnType<typeof vi.fn>).mockResolvedValue({
        active: {
          topic: 'AI safety',
          state: 'researching',
          progress: 50,
          startedAt: '2026-03-05T10:00:00Z',
        },
        waiting: 0,
      });

      routeMessage(makeMsg({ text: '/research-status' }), deps);

      await vi.waitFor(() => {
        expect(deps.telegram.sendMessage).toHaveBeenCalledWith(
          456,
          expect.stringContaining('AI safety'),
        );
      });
    });
  });

  describe('/research command', () => {
    it('enqueues research job under the stable Telegram update identity and confirms', async () => {
      const deps = makeDeps();
      await routeMessage(makeMsg({ text: '/research AI safety in production systems' }), deps);

      expect(deps.queues.enqueueResearch).toHaveBeenCalledWith(
        'telegram:1001:research',
        expect.objectContaining({ prompt: 'AI safety in production systems' }),
      );
      expect(deps.telegram.sendMessage).toHaveBeenCalledWith(
        456,
        expect.stringContaining('Research enqueued'),
      );
    });

    it('rejects when quota is too low', async () => {
      const deps = makeDeps();
      (deps.quotaTracker.hasQuota as ReturnType<typeof vi.fn>).mockResolvedValue(false);

      routeMessage(makeMsg({ text: '/research AI safety' }), deps);

      await vi.waitFor(() => {
        expect(deps.telegram.sendMessage).toHaveBeenCalledWith(
          456,
          expect.stringContaining('quota too low'),
        );
      });
      expect(deps.queues.enqueueResearch).not.toHaveBeenCalled();
    });

    it('sends error for empty topic', async () => {
      const deps = makeDeps();
      routeMessage(makeMsg({ text: '/research' }), deps);

      await vi.waitFor(() => {
        expect(deps.telegram.sendMessage).toHaveBeenCalledWith(456, expect.any(String));
      });
      expect(deps.queues.enqueueResearch).not.toHaveBeenCalled();
    });
  });

  describe('reply-to-message routing', () => {
    it('branches to the replied-to conversation before enqueueing chat', async () => {
      const deps = makeDeps();
      (deps.sessionStore.getMessageReference as ReturnType<typeof vi.fn>).mockResolvedValue({
        schemaVersion: 1,
        backend: 'claude',
        sessionId: 'session-abc',
      });
      (deps.sessionStore.advance as ReturnType<typeof vi.fn>).mockResolvedValue({
        schemaVersion: 1,
        generation: 4,
        revision: 0,
        backend: 'claude',
        sessionId: 'session-abc',
        lastActivityAt: '2026-08-14T10:00:00.000Z',
      });

      const replyContext = {
        kind: 'text' as const,
        messageId: 789,
        author: 'assistant' as const,
        text: 'Earlier scheduled result',
        truncated: false,
      };
      await routeMessage(makeMsg({ text: 'follow up', replyContext }), deps);

      expect(deps.sessionStore.getMessageReference).toHaveBeenCalledWith(456, 789);
      expect(deps.sessionStore.advance).toHaveBeenCalledWith(
        456,
        'telegram:1001:chat',
        { kind: 'resume', backend: 'claude', sessionId: 'session-abc' },
        expect.any(String),
      );
      expect(deps.queues.enqueueChat).toHaveBeenCalledWith(
        expect.objectContaining({
          conversation: {
            generation: 4,
            revision: 0,
            backend: 'claude',
            sessionId: 'session-abc',
          },
          replyContext,
        }),
      );
    });

    it('keeps quoted text when the replied-to message has no saved session mapping', async () => {
      const deps = makeDeps();
      const replyContext = {
        kind: 'text' as const,
        messageId: 999,
        author: 'assistant' as const,
        text: 'Garmin sync failed: timeout',
        truncated: false,
      };

      await routeMessage(makeMsg({ text: 'Please rerun', replyContext }), deps);

      expect(deps.sessionStore.getMessageReference).toHaveBeenCalledWith(456, 999);
      expect(deps.sessionStore.advance).not.toHaveBeenCalled();
      expect(deps.queues.enqueueChat).toHaveBeenCalledWith(
        expect.objectContaining({ replyContext }),
      );
    });
  });

  it('keeps what strangers wrote on dotslash.dev out of the chat job when the user replies', async () => {
    const stored = { email: 'a@b.dk', message: 'STRANGER TEXT', timestamp: '2026-12-29T21:14:00Z' };
    const text = contactsMessage(parseContacts(JSON.stringify(stored)).contacts);
    if (text === null) throw new Error('expected a message');
    const deps = makeDeps();
    const replyContext = {
      kind: 'text',
      messageId: 9,
      author: 'assistant',
      text,
      truncated: false,
    } as const;
    await routeMessage(makeMsg({ text: 'write them back', replyContext }), deps);

    const job = vi.mocked(deps.queues.enqueueChat).mock.calls[0]?.[0];
    expect(job?.text).toBe('write them back');
    expect(job?.replyContext).toEqual({ kind: 'non-text', messageId: 9, author: 'assistant' });
    expect(JSON.stringify(job)).not.toContain('STRANGER TEXT');
  });

  describe('/ask command', () => {
    let vaultDir: string;
    const slug = 'demo-topic';
    const notebookId = 'nb-xyz';

    beforeEach(() => {
      vaultDir = mkdtempSync(join(tmpdir(), 'reclaw-ask-'));
      const hubDir = join(vaultDir, 'research/runs', slug);
      mkdirSync(hubDir, { recursive: true });
      writeFileSync(
        join(hubDir, '_index.md'),
        `---\ntitle: Demo Topic\nnotebook_id: ${notebookId}\n---\n\nbody\n`,
        'utf8',
      );
    });

    const cleanup = (): void => {
      try {
        rmSync(vaultDir, { recursive: true, force: true });
      } catch {
        // best-effort
      }
    };

    const makeNotebookLM = (answerText: string): NotebookLMAdapter =>
      ({
        chat: vi.fn().mockResolvedValue({
          ok: true,
          value: { text: answerText, citations: [], rawData: {} },
        }),
        listSources: vi.fn().mockResolvedValue({ ok: true, value: [] }),
        // The router only uses chat + listSources; cast through unknown for the rest.
      }) as unknown as NotebookLMAdapter;

    it('chunks long /ask replies into multiple Telegram messages', async () => {
      // Long enough that resolvedText alone overflows 4096-char Telegram limit.
      const longAnswer = 'lorem ipsum dolor sit amet. '.repeat(400);
      const deps = makeDeps({
        vaultBasePath: vaultDir,
        getNotebookLM: () => Promise.resolve(makeNotebookLM(longAnswer)),
      });

      try {
        routeMessage(makeMsg({ text: `/ask ${slug} What is the gist?` }), deps);

        await vi.waitFor(() => {
          expect(deps.telegram.sendChunkedMessage).toHaveBeenCalled();
        });

        const call = (deps.telegram.sendChunkedMessage as ReturnType<typeof vi.fn>).mock.calls.at(
          0,
        );
        if (call === undefined) throw new Error('Expected a chunked /ask response');
        const [chatId, chunks] = call as [number, readonly string[]];
        expect(chatId).toBe(456);
        expect(chunks.length).toBeGreaterThan(1);
        for (const chunk of chunks) {
          expect(chunk.length).toBeLessThanOrEqual(4096);
        }
        expect(chunks.join('')).toContain('lorem ipsum');
      } finally {
        cleanup();
      }
    });

    it('persists the answer to the vault QA folder and links it from the hub', async () => {
      const deps = makeDeps({
        vaultBasePath: vaultDir,
        getNotebookLM: () => Promise.resolve(makeNotebookLM('Persisted answer.')),
      });

      try {
        routeMessage(makeMsg({ text: `/ask ${slug} What gets stored?` }), deps);

        const qaPath = join(vaultDir, 'research/runs', slug, 'QA', 'What gets stored.md');
        await vi.waitFor(() => {
          expect(existsSync(qaPath)).toBe(true);
        });

        const qa = readFileSync(qaPath, 'utf8');
        expect(qa).toContain('# What gets stored?');
        expect(qa).toContain('Persisted answer.');

        await vi.waitFor(() => {
          const hub = readFileSync(join(vaultDir, 'research/runs', slug, '_index.md'), 'utf8');
          expect(hub).toContain('- [[What gets stored]]');
        });
      } finally {
        cleanup();
      }
    });

    it('sends short /ask replies as a single chunk', async () => {
      const deps = makeDeps({
        vaultBasePath: vaultDir,
        getNotebookLM: () => Promise.resolve(makeNotebookLM('short answer.')),
      });

      try {
        routeMessage(makeMsg({ text: `/ask ${slug} hi?` }), deps);

        await vi.waitFor(() => {
          expect(deps.telegram.sendChunkedMessage).toHaveBeenCalled();
        });

        const call = (deps.telegram.sendChunkedMessage as ReturnType<typeof vi.fn>).mock.calls.at(
          0,
        );
        if (call === undefined) throw new Error('Expected a chunked /ask response');
        const [, chunks] = call as [number, readonly string[]];
        expect(chunks.length).toBe(1);
        expect(chunks[0]).toContain('short answer.');
      } finally {
        cleanup();
      }
    });

    it('reports a friendly error when /ask is missing the question', async () => {
      const getNotebookLM = vi.fn();
      const deps = makeDeps({
        vaultBasePath: vaultDir,
        getNotebookLM,
      });

      try {
        routeMessage(makeMsg({ text: '/ask demo-topic' }), deps);

        await vi.waitFor(() => {
          expect(deps.telegram.sendMessage).toHaveBeenCalledWith(
            456,
            expect.stringMatching(/Usage: \/ask/),
          );
        });
        expect(getNotebookLM).not.toHaveBeenCalled();
        expect(deps.telegram.sendChunkedMessage).not.toHaveBeenCalled();
      } finally {
        cleanup();
      }
    });

    it('reports a friendly error when the topic slug has no hub note', async () => {
      const chatSpy = vi.fn();
      const notebook = {
        chat: chatSpy,
        listSources: vi.fn(),
      } as unknown as NotebookLMAdapter;
      const deps = makeDeps({
        vaultBasePath: vaultDir,
        getNotebookLM: () => Promise.resolve(notebook),
      });

      try {
        routeMessage(makeMsg({ text: '/ask no-such-topic Why?' }), deps);

        await vi.waitFor(() => {
          expect(deps.telegram.sendMessage).toHaveBeenCalledWith(
            456,
            expect.stringMatching(/no research topic/i),
          );
        });
        expect(chatSpy).not.toHaveBeenCalled();
      } finally {
        cleanup();
      }
    });

    it('reports quota exhaustion before calling NotebookLM', async () => {
      const chatSpy = vi.fn();
      const notebook = {
        chat: chatSpy,
        listSources: vi.fn(),
      } as unknown as NotebookLMAdapter;
      const deps = makeDeps({
        vaultBasePath: vaultDir,
        getNotebookLM: () => Promise.resolve(notebook),
      });
      (deps.quotaTracker.hasQuota as ReturnType<typeof vi.fn>).mockResolvedValue(false);

      try {
        routeMessage(makeMsg({ text: `/ask ${slug} What now?` }), deps);

        await vi.waitFor(() => {
          expect(deps.telegram.sendMessage).toHaveBeenCalledWith(
            456,
            expect.stringMatching(/quota exhausted/i),
          );
        });
        expect(chatSpy).not.toHaveBeenCalled();
      } finally {
        cleanup();
      }
    });

    it('reports when NotebookLM is not configured on this instance', async () => {
      const deps = makeDeps({
        vaultBasePath: vaultDir,
        getNotebookLM: () => Promise.resolve(null),
      });

      try {
        routeMessage(makeMsg({ text: `/ask ${slug} Hello?` }), deps);

        await vi.waitFor(() => {
          expect(deps.telegram.sendMessage).toHaveBeenCalledWith(
            456,
            expect.stringMatching(/NotebookLM is not configured/i),
          );
        });
        expect(deps.telegram.sendChunkedMessage).not.toHaveBeenCalled();
      } finally {
        cleanup();
      }
    });

    it('reports when /ask is not wired up (missing vault path / adapter)', async () => {
      // No vaultBasePath / getNotebookLM provided.
      const deps = makeDeps();

      try {
        routeMessage(makeMsg({ text: `/ask ${slug} hi?` }), deps);

        await vi.waitFor(() => {
          expect(deps.telegram.sendMessage).toHaveBeenCalledWith(
            456,
            expect.stringMatching(/not wired up/i),
          );
        });
        expect(deps.telegram.sendChunkedMessage).not.toHaveBeenCalled();
      } finally {
        cleanup();
      }
    });

    it('warns when source lookup fails but still delivers the NotebookLM answer', async () => {
      const notebook = {
        chat: vi.fn().mockResolvedValue({
          ok: true,
          value: { text: 'Answer without source metadata.', citations: [], rawData: {} },
        }),
        listSources: vi.fn().mockResolvedValue({
          ok: false,
          error: { message: 'source API unavailable' },
        }),
      } as unknown as NotebookLMAdapter;
      const deps = makeDeps({
        vaultBasePath: vaultDir,
        getNotebookLM: () => Promise.resolve(notebook),
      });

      try {
        await routeMessage(makeMsg({ text: `/ask ${slug} What happened?` }), deps);

        expect(deps.telegram.sendMessage).toHaveBeenCalledWith(
          456,
          expect.stringMatching(/source lookup failed.*source API unavailable/i),
        );
        expect(deps.telegram.sendChunkedMessage).toHaveBeenCalledWith(
          456,
          expect.arrayContaining([expect.stringContaining('Answer without source metadata.')]),
        );
      } finally {
        cleanup();
      }
    });

    it('surfaces NotebookLM chat errors back to Telegram', async () => {
      const notebook = {
        chat: vi.fn().mockResolvedValue({
          ok: false,
          error: { message: 'rate limited' },
        }),
        listSources: vi.fn().mockResolvedValue({ ok: true, value: [] }),
      } as unknown as NotebookLMAdapter;
      const deps = makeDeps({
        vaultBasePath: vaultDir,
        getNotebookLM: () => Promise.resolve(notebook),
      });

      try {
        routeMessage(makeMsg({ text: `/ask ${slug} What broke?` }), deps);

        await vi.waitFor(() => {
          expect(deps.telegram.sendMessage).toHaveBeenCalledWith(
            456,
            expect.stringMatching(/NotebookLM error: rate limited/),
          );
        });
        expect(deps.telegram.sendChunkedMessage).not.toHaveBeenCalled();
      } finally {
        cleanup();
      }
    });
  });

  describe('default chat routing', () => {
    it('enqueues a chat job with the stable Telegram update identity', async () => {
      const deps = makeDeps();
      await routeMessage(makeMsg({ text: 'Hello!' }), deps);

      expect(deps.queues.enqueueChat).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'telegram:1001:chat' }),
      );
    });

    it('preserves extracted PDF text paths in the durable chat job', async () => {
      const deps = makeDeps();
      await routeMessage(
        makeMsg({ text: '', documentPaths: ['/state/reclaw/1001.pdf.txt'] }),
        deps,
      );

      expect(deps.queues.enqueueChat).toHaveBeenCalledWith(
        expect.objectContaining({
          text: '',
          documentPaths: ['/state/reclaw/1001.pdf.txt'],
        }),
      );
    });

    it('preserves permanent upload metadata in the durable chat job', async () => {
      const deps = makeDeps();
      const storedUploads = [
        {
          path: '/data/telegram-1001.skill',
          displayName: 'bundle.skill',
          mimeType: 'application/octet-stream',
          sizeBytes: 4,
        },
      ];

      await routeMessage(makeMsg({ text: '', storedUploads }), deps);

      expect(deps.queues.enqueueChat).toHaveBeenCalledWith(
        expect.objectContaining({ text: '', storedUploads }),
      );
    });

    it('treats command-like upload captions as chat', async () => {
      const deps = makeDeps();
      await routeMessage(
        makeMsg({
          text: '/help',
          storedUploads: [
            {
              path: '/data/telegram-1001.skill',
              displayName: 'bundle.skill',
              mimeType: null,
              sizeBytes: 4,
            },
          ],
        }),
        deps,
      );
      expect(deps.queues.enqueueChat).toHaveBeenCalledWith(
        expect.objectContaining({ text: '/help' }),
      );
      expect(deps.telegram.sendMessage).not.toHaveBeenCalledWith(
        456,
        expect.stringContaining('Available commands'),
      );
    });

    it('returns cleanup ownership when a terminal duplicate no longer needs its recreated spool file', async () => {
      const deps = makeDeps();
      (deps.queues.enqueueChat as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
        'terminal-duplicate',
      );

      const result = await routeMessage(
        makeMsg({ text: 'Repeat', documentPaths: ['/state/reclaw/1001.pdf.txt'] }),
        deps,
      );

      expect(result).toEqual({ kind: 'remove-source-files' });
    });

    it('treats command-like PDF captions as chat so the attachment has a cleanup owner', async () => {
      const deps = makeDeps();
      await routeMessage(
        makeMsg({ text: '/help', documentPaths: ['/state/reclaw/1001.pdf.txt'] }),
        deps,
      );

      expect(deps.queues.enqueueChat).toHaveBeenCalledWith(
        expect.objectContaining({
          text: '/help',
          documentPaths: ['/state/reclaw/1001.pdf.txt'],
        }),
      );
      expect(deps.telegram.sendMessage).not.toHaveBeenCalledWith(
        456,
        expect.stringContaining('Available commands'),
      );
    });

    it('derives the same job identity when Telegram redelivers an update', async () => {
      const deps = makeDeps();
      const msg = makeMsg({ text: 'Deliver exactly once' });

      await routeMessage(msg, deps);
      await routeMessage(msg, deps);

      const ids = (deps.queues.enqueueChat as ReturnType<typeof vi.fn>).mock.calls.map(
        ([job]) => (job as { id: string }).id,
      );
      expect(ids).toEqual(['telegram:1001:chat', 'telegram:1001:chat']);
    });

    it('rejects when durable enqueue fails', async () => {
      const deps = makeDeps();
      (deps.queues.enqueueChat as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
        new Error('redis unavailable'),
      );

      await expect(routeMessage(makeMsg({ text: 'Do not acknowledge me' }), deps)).rejects.toThrow(
        'redis unavailable',
      );
    });

    it('does not call any command handlers for regular text', async () => {
      const deps = makeDeps();
      routeMessage(makeMsg({ text: 'What is the weather?' }), deps);

      await vi.waitFor(() => {
        expect(deps.queues.enqueueChat).toHaveBeenCalled();
      });
      expect(deps.sessionStore.advance).not.toHaveBeenCalled();
      expect(deps.queues.enqueueReminder).not.toHaveBeenCalled();
      expect(deps.queues.enqueueResearch).not.toHaveBeenCalled();
    });
  });

  describe('/tmux command', () => {
    it.each(['/tmux', ' /TMUX '])('shows tmux for %j, without an agent', async (text) => {
      const deps = makeDeps();
      await routeMessage(makeMsg({ text }), deps);
      expect(deps.showTmux).toHaveBeenCalledWith(456);
      expect(deps.queues.enqueueChat).not.toHaveBeenCalled();
    });

    it('is not every word that begins like it', async () => {
      const deps = makeDeps();
      await routeMessage(makeMsg({ text: '/tmuxes' }), deps);
      expect(deps.showTmux).not.toHaveBeenCalled();
    });
  });

  describe('/power command', () => {
    it.each<[string, PowerCommand]>([
      ['/power', { kind: 'status' }],
      ['/power on', { kind: 'on' }],
      ['/power status', { kind: 'status' }],
      ['/power off --force', { kind: 'off', force: true }],
    ])('routes %j to the power desk, without an agent', async (text, value) => {
      const deps = makeDeps();
      await routeMessage(makeMsg({ text }), deps);
      expect(deps.handlePower).toHaveBeenCalledWith(456, { ok: true, value });
      expect(deps.queues.enqueueChat).not.toHaveBeenCalled();
    });

    it('routes an invalid /power command as a typed rejection for the power desk', async () => {
      const deps = makeDeps();
      await routeMessage(makeMsg({ text: '/power nonsense' }), deps);
      expect(deps.handlePower).toHaveBeenCalledWith(456, {
        ok: false,
        error: { kind: 'invalid-command' },
      });
      expect(deps.queues.enqueueChat).not.toHaveBeenCalled();
    });

    it.each(['/powerfoo', '/powered on'])('leaves %j to chat', async (text) => {
      const deps = makeDeps();
      await routeMessage(makeMsg({ text }), deps);
      expect(deps.handlePower).not.toHaveBeenCalled();
      expect(deps.queues.enqueueChat).toHaveBeenCalledOnce();
    });

    it('lists /power in /help', async () => {
      const deps = makeDeps();
      await routeMessage(makeMsg({ text: '/help' }), deps);
      expect(deps.telegram.sendMessage).toHaveBeenCalledWith(
        456,
        expect.stringContaining(
          '/power [status|on|off|off --force|off in 2h [--force]|off at 23:30 [--force]|schedule|cancel] — Control the AI workstation via its Shelly plug',
        ),
      );
    });
  });

  describe('/prs command', () => {
    it.each(['/pr', '/PR', '  /pr  ', '/prs', '/PRS', '  /prs  '])(
      'routes %j to merge desk, without an agent',
      async (text) => {
        const deps = makeDeps();
        await routeMessage(makeMsg({ text }), deps);
        expect(deps.handlePrs).toHaveBeenCalledWith(456, { ok: true, value: { kind: 'list' } });
        expect(deps.queues.enqueueChat).not.toHaveBeenCalled();
      },
    );

    it.each(['/pr extra', '/prs extra'])(
      'routes %j with unexpected args as a typed rejection',
      async (text) => {
        const deps = makeDeps();
        await routeMessage(makeMsg({ text }), deps);
        expect(deps.handlePrs).toHaveBeenCalledWith(456, {
          ok: false,
          error: { kind: 'unexpected-args' },
        });
        expect(deps.queues.enqueueChat).not.toHaveBeenCalled();
      },
    );

    it.each(['/pr2', '/prss', '/prstatus', '/prompt'])('leaves %j to chat', async (text) => {
      const deps = makeDeps();
      await routeMessage(makeMsg({ text }), deps);
      expect(deps.handlePrs).not.toHaveBeenCalled();
      expect(deps.queues.enqueueChat).toHaveBeenCalledOnce();
    });

    it('lists /prs (and /pr) in /help', async () => {
      const deps = makeDeps();
      await routeMessage(makeMsg({ text: '/help' }), deps);
      expect(deps.telegram.sendMessage).toHaveBeenCalledWith(
        456,
        expect.stringContaining(
          '/prs (or /pr) — List open pull requests in Merge Desk and what each waits for',
        ),
      );
    });
  });

  describe('/bank command', () => {
    it.each([
      ['/bank', { ok: true, value: { kind: 'status' } }],
      ['/bank status', { ok: true, value: { kind: 'status' } }],
      ['/bank sync', { ok: true, value: { kind: 'sync' } }],
      ['/bank link', { ok: true, value: { kind: 'link' } }],
      [
        '/bank authorize https://bank.peterstorm.io/callback?code=a&state=b',
        {
          ok: true,
          value: {
            kind: 'authorize',
            address: 'https://bank.peterstorm.io/callback?code=a&state=b',
          },
        },
      ],
      ['/bank authorize', { ok: false, error: { kind: 'missing-address' } }],
      ['/bank bogus', { ok: false, error: { kind: 'usage' } }],
    ])('routes %j to bank desk, without an agent', async (text, expected) => {
      const deps = makeDeps();
      await routeMessage(makeMsg({ text }), deps);
      expect(deps.handleBank).toHaveBeenCalledWith(456, expected);
      expect(deps.queues.enqueueChat).not.toHaveBeenCalled();
    });

    it.each(['/banking', '/banks', '/bank2'])('leaves %j to chat', async (text) => {
      const deps = makeDeps();
      await routeMessage(makeMsg({ text }), deps);
      expect(deps.handleBank).not.toHaveBeenCalled();
      expect(deps.queues.enqueueChat).toHaveBeenCalledOnce();
    });

    it('lists /bank in /help', async () => {
      const deps = makeDeps();
      await routeMessage(makeMsg({ text: '/help' }), deps);
      expect(deps.telegram.sendMessage).toHaveBeenCalledWith(
        456,
        expect.stringContaining(
          '/bank [status|sync|link|authorize <address>] — Check bank balances, sync now, or re-link with MitID',
        ),
      );
    });
  });

  describe('/food command', () => {
    const PLAIN = { plain: true, noPreview: true };
    const replyContext = {
      kind: 'text',
      messageId: 9,
      author: 'assistant',
      text: '🍲 One dish\n1. Stew: about 100 kr for 8 portions\n   https://mummum.dk/stew/',
      truncated: false,
    } as const;

    it('plans, and sends the answer as plain text without previews', async () => {
      const deps = makeDeps({ askFood: vi.fn().mockResolvedValue('the plan') });
      await routeMessage(makeMsg({ text: '/food' }), deps);
      await vi.waitFor(() =>
        expect(deps.telegram.sendChunkedMessage).toHaveBeenCalledWith(456, ['the plan'], PLAIN),
      );
      expect(deps.askFood).toHaveBeenCalledWith({ kind: 'plan' });
      expect(deps.queues.enqueueChat).not.toHaveBeenCalled();
    });

    it('fills the basket on a choice, without an agent', async () => {
      const deps = makeDeps();
      await routeMessage(makeMsg({ text: '1', replyContext }), deps);
      expect(deps.askFood).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'fill',
          dishes: [{ id: 'https://mummum.dk/stew/', portions: 8 }],
        }),
      );
      expect(deps.queues.enqueueChat).not.toHaveBeenCalled();
    });

    it.each([
      ['another question', { text: 'is it spicy?', replyContext }],
      ['a number that answers nothing', { text: '1' }],
      ['a choice with a photo', { text: '1', replyContext, imagePaths: ['/tmp/a.jpg'] }],
    ])('leaves %s to chat', async (_, message) => {
      const deps = makeDeps();
      await routeMessage(makeMsg(message), deps);
      expect(deps.queues.enqueueChat).toHaveBeenCalledOnce();
      expect(deps.askFood).not.toHaveBeenCalled();
    });

    it('explains itself and asks nobody when it cannot be read', async () => {
      const deps = makeDeps();
      await routeMessage(makeMsg({ text: '/food pizza' }), deps);
      await routeMessage(makeMsg({ text: '4', replyContext }), deps);
      expect(vi.mocked(deps.telegram.sendMessage).mock.calls.map(([, text]) => text)).toEqual([
        expect.stringContaining('/food <link'),
        expect.stringContaining('offers 1'),
      ]);
      expect(deps.askFood).not.toHaveBeenCalled();
    });

    it('does not hold back other messages, and tells of a failure', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const waiting = makeDeps({ askFood: () => new Promise(() => {}) });
      await expect(routeMessage(makeMsg({ text: '/food' }), waiting)).resolves.toBeUndefined();
      const deps = makeDeps({ askFood: () => Promise.reject(new Error('odd')) });
      await routeMessage(makeMsg({ text: '/food' }), deps);
      await vi.waitFor(() =>
        expect(deps.telegram.sendChunkedMessage).toHaveBeenCalledWith(
          456,
          [expect.stringContaining('failed unexpectedly')],
          PLAIN,
        ),
      );
    });
  });

  describe('/mail command', () => {
    const PLAIN = { plain: true, noPreview: true };
    const answer = '📬 when is the plumber coming?\n\nTuesday. EMAIL TEXT';
    const replyContext = {
      kind: 'text',
      messageId: 9,
      author: 'assistant',
      text: answer,
      truncated: false,
    } as const;

    it('acknowledges, then sends the answer as plain text without previews', async () => {
      const searchMail = vi.fn().mockResolvedValue(answer);
      const deps = makeDeps({ searchMail });
      await routeMessage(makeMsg({ text: '/mail when is the plumber coming?' }), deps);

      expect(deps.telegram.sendMessage).toHaveBeenNthCalledWith(
        1,
        456,
        expect.stringContaining('Searching'),
        PLAIN,
      );
      await vi.waitFor(() =>
        expect(deps.telegram.sendMessage).toHaveBeenNthCalledWith(2, 456, answer, PLAIN),
      );
      expect(searchMail).toHaveBeenCalledWith({
        earlier: [],
        current: 'when is the plumber coming?',
      });
      expect(deps.queues.enqueueChat).not.toHaveBeenCalled();
    });

    it('does not hold back other messages while it searches', async () => {
      const deps = makeDeps({ searchMail: () => new Promise(() => {}) });
      await expect(routeMessage(makeMsg({ text: '/mail q' }), deps)).resolves.toBeUndefined();
    });

    it('turns a reply to a mail answer into a mail question, never a chat job', async () => {
      const searchMail = vi.fn().mockResolvedValue('x');
      const deps = makeDeps({ searchMail });
      await routeMessage(makeMsg({ text: 'and the price?', replyContext }), deps);

      expect(searchMail).toHaveBeenCalledWith({
        earlier: ['when is the plumber coming?'],
        current: 'and the price?',
      });
      expect(deps.queues.enqueueChat).not.toHaveBeenCalled();
    });

    it('keeps the email text out of the chat job when the reply carries a file', async () => {
      const deps = makeDeps({ searchMail: vi.fn() });
      await routeMessage(
        makeMsg({ text: 'see this', replyContext, imagePaths: ['/tmp/a.jpg'] }),
        deps,
      );

      const job = vi.mocked(deps.queues.enqueueChat).mock.calls[0]?.[0];
      expect(job?.replyContext).toEqual({ kind: 'non-text', messageId: 9, author: 'assistant' });
      expect(JSON.stringify(job)).not.toContain('EMAIL TEXT');
    });

    it('still routes a reply to a mail answer away from chat when mail search is off', async () => {
      const deps = makeDeps();
      await routeMessage(makeMsg({ text: 'and the price?', replyContext }), deps);
      expect(deps.queues.enqueueChat).not.toHaveBeenCalled();
      expect(deps.telegram.sendMessage).toHaveBeenCalledWith(
        456,
        expect.stringContaining('not set up'),
      );
    });

    it('explains usage without a question', async () => {
      const deps = makeDeps({ searchMail: vi.fn() });
      await routeMessage(makeMsg({ text: '/mail' }), deps);
      expect(deps.telegram.sendMessage).toHaveBeenCalledWith(
        456,
        expect.stringContaining('Usage: /mail'),
      );
    });

    it('reports a crashed search by error name only', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const deps = makeDeps({ searchMail: () => Promise.reject(new TypeError('EMAIL TEXT')) });
      await routeMessage(makeMsg({ text: '/mail q' }), deps);
      await vi.waitFor(() =>
        expect(deps.telegram.sendMessage).toHaveBeenLastCalledWith(
          456,
          expect.stringContaining('(TypeError)'),
          PLAIN,
        ),
      );
      expect(JSON.stringify(log.mock.calls)).not.toContain('EMAIL TEXT');
    });

    it('says so when the answer could not be sent, and survives when that fails too', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const deps = makeDeps({ searchMail: vi.fn().mockResolvedValue(answer) });
      vi.mocked(deps.telegram.sendMessage)
        .mockResolvedValueOnce(1)
        .mockRejectedValueOnce(new Error('network'))
        .mockRejectedValueOnce(new Error('still down'));
      await routeMessage(makeMsg({ text: '/mail q' }), deps);
      await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(2));

      expect(deps.telegram.sendMessage).toHaveBeenLastCalledWith(
        456,
        expect.stringMatching(/^📬 q\n\n.*could not be sent/),
        PLAIN,
      );
      expect(log.mock.calls.flat().join('\n')).toMatch(
        /not delivered to 456: network[\s\S]*still down/,
      );
    });

    it('leaves words that only start with /mail to chat', async () => {
      const deps = makeDeps({ searchMail: vi.fn() });
      await routeMessage(makeMsg({ text: '/mailbox' }), deps);
      expect(deps.queues.enqueueChat).toHaveBeenCalledOnce();
    });
  });
});

describe('routeMessage: typographic dashes', () => {
  it('reads /power off in 2h —force as --force', async () => {
    const handlePower = vi.fn(async () => {});
    const deps = { ...makeDeps(), handlePower };
    await routeMessage(makeMsg({ text: '/power off in 2h —force' }), deps);
    expect(handlePower).toHaveBeenCalledWith(456, {
      ok: true,
      value: { kind: 'schedule-off', delayMs: 7_200_000, force: true },
    });
  });
});
