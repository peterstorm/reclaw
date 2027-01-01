import {
  type Mock,
  type MockInstance,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { type ShownReview, WHY_QUESTION, fugueAccessSchema } from './core/fugue-review.js';
import { type ClaudeModel, NO_FALLBACK } from './core/model-selection.js';
import { makeResearchJobData } from './core/research-types.js';
import { parseSkillConfig } from './core/skill-config.js';
import { ok, skillRegistryFromList } from './core/types.js';
import {
  type ChatJob,
  type JobId,
  type ScheduledJob,
  type SkillId,
  type SkillRegistry,
  makeChatJob,
  makeConversationGeneration,
  makeConversationRevision,
  makePodcastJob,
  makeTelegramUpdateId,
  makeTelegramUserId,
} from './core/types.js';
import type { PlugReading, WorkstationPowerPort } from './core/workstation-power.js';
import { fakeQueueOperations } from './infra/__fixtures__/queue-operations.js';
import type {
  AgentOptions,
  AgentResult,
  runAgent,
  runAgentStreaming,
} from './infra/agent-backends/index.js';
import type { AppConfig } from './infra/config.js';
import type { NotebookLMAdapter, NotebookLMCredentials } from './infra/notebooklm-client.js';
import type {
  TelegramIncomingDisposition,
  TelegramIncomingMessage,
  createTelegramAdapter,
} from './infra/telegram.js';
import { type BootstrapDeps, bootstrap } from './main.js';
import type { handleChatJob } from './orchestration/chat-handler.js';
import { NOT_KNOWN } from './orchestration/fugue-reviews.js';
import type { ResearchJobLike, handleResearchJob } from './orchestration/research-handler.js';
import type { handleScheduledJob } from './orchestration/scheduled-handler.js';
import type { importScriptModule } from './orchestration/script-skill.js';
import { ONLY_IN_PRIVATE, WHICH_PANE } from './orchestration/tmux-desk.js';
import type { createWorkers } from './orchestration/worker.js';

// NOTE: We do NOT use vi.mock() here because vitest + bun does not properly
// intercept module evaluation for mocked modules in this runtime. Instead,
// all infrastructure deps are injected directly into bootstrap() as the
// BootstrapDeps parameter, which skips the dynamic imports for those modules.

// ─── Fixtures ────────────────────────────────────────────────────────────────

const mockConfig: AppConfig = {
  telegramToken: 'test-token:abc123',
  authorizedUserIds: [111222333],
  redisHost: 'localhost',
  redisPort: 6379,
  workspacePath: '/workspace',
  skillsDir: '/workspace/skills',
  personalityPath: '/workspace/personality.md',
  chatTimeoutMs: 120_000,
  scheduledTimeoutMs: 300_000,
  latitude: 55.665,
  longitude: 12.57,
  timezone: 'Europe/Copenhagen',
  locationName: 'Copenhagen',
  agentBackend: 'claude' as const,
  tmuxNotices: 'off',
  agySkills: [],
  chatFallback: NO_FALLBACK,
  agentContainment: { kind: 'none' as const },
};
const AUTHORIZED_USER_ID = mockConfig.authorizedUserIds[0];
if (AUTHORIZED_USER_ID === undefined) throw new Error('Test config requires an authorized user');

const TOKEN_CREDENTIALS = { notebooklmAuthToken: 'nlm-token', notebooklmCookies: 'SID=abc' };
const GOOGLE_CREDENTIALS = { googleEmail: 'agent@example.com', googlePassword: 'hunter2' };

const podcastJobResult = makePodcastJob({
  id: 'telegram:7002:podcast' as JobId,
  chatId: 99988877,
  notePath: 'notes/agents.md',
  audioFormat: 0,
  audioLength: 2,
  enqueuedAt: '2026-08-14T10:00:00.000Z',
});
if (!podcastJobResult.ok) throw new Error(podcastJobResult.error);
const PODCAST_JOB = podcastJobResult.value;

const researchJobData = makeResearchJobData({
  now: new Date('2026-08-14T10:00:00.000Z'),
  prompt: 'agent memory',
  sourceHints: [],
  chatId: 99988877,
});
if (!researchJobData.ok) throw new Error(researchJobData.error);
/** The research handler under test never persists, so the job's write-backs are no-ops. */
const RESEARCH_JOB: ResearchJobLike = {
  data: researchJobData.value,
  updateData: async () => {},
  updateProgress: async () => {},
};

const SCHEDULED_JOB: ScheduledJob = {
  kind: 'scheduled',
  id: 'job-sched-001' as JobId,
  skillId: 'morning-briefing' as SkillId,
  triggeredAt: '2026-08-14T06:00:00Z',
  validUntil: '2026-08-14T06:30:00Z',
  trigger: 'cron',
};

const AGENT_SUCCESS: AgentResult = { ok: true, output: '', sessionId: null, durationMs: 1 };

function makeChatJobFixture(): ChatJob {
  const userId = makeTelegramUserId(111222333);
  const generation = makeConversationGeneration(0);
  const revision = makeConversationRevision(0);
  if (!userId.ok || !generation.ok || !revision.ok) throw new Error('Invalid chat-job fixture');
  const job = makeChatJob({
    id: 'telegram:7003:chat' as JobId,
    userId: userId.value,
    text: 'hello',
    chatId: 99988877,
    receivedAt: '2026-08-14T10:00:00.000Z',
    conversation: {
      generation: generation.value,
      revision: revision.value,
      backend: 'pi',
      sessionId: null,
    },
  });
  if (!job.ok) throw new Error(job.error);
  return job.value;
}
const CHAT_JOB = makeChatJobFixture();

/** Stands in for the NotebookLM SDK adapter: the job handlers under test never call it. */
function makeMockNotebookLM() {
  const dispose = vi.fn().mockResolvedValue(undefined);
  return { adapter: { dispose } as unknown as NotebookLMAdapter, dispose };
}

// ─── Fake component builders ──────────────────────────────────────────────────

const defaultUpdateIdResult = makeTelegramUpdateId(7001);
if (!defaultUpdateIdResult.ok) throw new Error(defaultUpdateIdResult.error);
const DEFAULT_UPDATE_ID = defaultUpdateIdResult.value;

type MockIncomingMessage = Omit<TelegramIncomingMessage, 'updateId'> & {
  readonly updateId?: TelegramIncomingMessage['updateId'];
};

function makeMockTelegram() {
  let onMessageHandler:
    | ((msg: TelegramIncomingMessage) => Promise<TelegramIncomingDisposition | undefined>)
    | null = null;
  return {
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    sendMessage: vi.fn().mockResolvedValue(1000),
    sendChunkedMessage: vi.fn().mockResolvedValue([1000]),
    onStopPressed: vi.fn(),
    onButtonPressed: vi.fn(),
    onReply: vi.fn(),
    onMessage: vi.fn(
      (
        handler: (msg: TelegramIncomingMessage) => Promise<TelegramIncomingDisposition | undefined>,
      ) => {
        onMessageHandler = handler;
      },
    ),
    _triggerMessage: (
      msg: MockIncomingMessage,
    ): Promise<TelegramIncomingDisposition | undefined> => {
      if (onMessageHandler === null)
        return Promise.reject(new Error('onMessage handler not registered'));
      return onMessageHandler({ ...msg, updateId: msg.updateId ?? DEFAULT_UPDATE_ID });
    },
  };
}

function makeMockQueues() {
  return {
    chat: {
      close: vi.fn().mockResolvedValue(undefined),
      on: vi.fn(),
      drain: vi.fn().mockResolvedValue(undefined),
      clean: vi.fn().mockResolvedValue(undefined),
    },
    scheduled: { close: vi.fn().mockResolvedValue(undefined), on: vi.fn() },
    reminder: { close: vi.fn().mockResolvedValue(undefined), on: vi.fn() },
    research: {
      close: vi.fn().mockResolvedValue(undefined),
      on: vi.fn(),
      add: vi.fn().mockResolvedValue(undefined),
    },
    podcast: { close: vi.fn().mockResolvedValue(undefined), on: vi.fn() },
    delivery: { close: vi.fn().mockResolvedValue(undefined), on: vi.fn() },
    ...fakeQueueOperations(),
  };
}

function makeMockSkillWatcher() {
  let changeHandler: ((registry: SkillRegistry) => void) | null = null;
  return {
    start: vi.fn(),
    stop: vi.fn().mockResolvedValue(undefined),
    getRegistry: vi.fn().mockReturnValue(new Map()),
    onRegistryChange: vi.fn((handler: (registry: SkillRegistry) => void) => {
      changeHandler = handler;
    }),
    ready: vi.fn().mockResolvedValue(undefined),
    _triggerChange: (registry: SkillRegistry) => {
      changeHandler?.(registry);
    },
  };
}

function makeMockScheduler() {
  return {
    reconcile: vi.fn(),
    stop: vi.fn(),
    getActiveJobs: vi.fn().mockReturnValue([]),
    resolveDependents: vi.fn(),
  };
}

function makeMockWorkers() {
  return {
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
  };
}

function makeMockSessionStore() {
  const current = {
    schemaVersion: 1 as const,
    generation: 0,
    revision: 0,
    backend: 'claude' as const,
    sessionId: null,
    lastActivityAt: '2026-08-14T10:00:00.000Z',
  };
  return {
    getCurrent: vi.fn().mockResolvedValue(current),
    advance: vi.fn().mockResolvedValue({ ...current, generation: 1 }),
    commitSession: vi.fn().mockResolvedValue({ kind: 'committed' }),
    saveMessageReference: vi.fn().mockResolvedValue(undefined),
    getMessageReference: vi.fn().mockResolvedValue(null),
  };
}

function readingOf(relayClosed: boolean, watts: number): PlugReading {
  return { relayClosed, watts, volts: 230, amps: watts / 230, totalWh: 65 };
}

/** An in-memory workstation plug: running at 237 W unless a test sets it otherwise. */
function makeFakePowerPort() {
  let relayClosed = true;
  let watts = 237;
  let ping = true;
  const relayCalls: boolean[] = [];
  const port: WorkstationPowerPort = {
    readPlug: async () => readingOf(relayClosed, watts),
    setRelay: async (on) => {
      relayCalls.push(on);
      relayClosed = on;
    },
    sshPoweroff: async () => {},
    pingable: async () => ping,
  };
  return {
    port,
    relayCalls,
    setReading(closed: boolean, nextWatts: number): void {
      relayClosed = closed;
      watts = nextWatts;
    },
    setPing(next: boolean): void {
      ping = next;
    },
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('bootstrap', () => {
  let mockTelegram: ReturnType<typeof makeMockTelegram>;
  let mockQueues: ReturnType<typeof makeMockQueues>;
  let mockSkillWatcher: ReturnType<typeof makeMockSkillWatcher>;
  let mockScheduler: ReturnType<typeof makeMockScheduler>;
  let mockWorkers: ReturnType<typeof makeMockWorkers>;
  let mockSessionStore: ReturnType<typeof makeMockSessionStore>;
  let mockDisconnectRedis: ReturnType<typeof vi.fn>;
  let loadConfigMock: ReturnType<typeof vi.fn>;
  let createTelegramMock: ReturnType<typeof vi.fn>;
  let createQueuesMock: ReturnType<typeof vi.fn>;
  let createSkillWatcherMock: ReturnType<typeof vi.fn>;
  let createSchedulerMock: ReturnType<typeof vi.fn>;
  let createWorkersMock: Mock<typeof createWorkers>;
  let importScriptModuleMock: Mock<typeof importScriptModule>;
  let createSessionStoreMock: ReturnType<typeof vi.fn>;
  let createNotebookLMMock: Mock<
    (credentials: NotebookLMCredentials) => Promise<NotebookLMAdapter>
  >;
  let mockNotebookLM: ReturnType<typeof makeMockNotebookLM>;
  let handlePodcastJobMock: ReturnType<typeof vi.fn>;
  let handleScheduledJobMock: ReturnType<typeof vi.fn>;
  let handleResearchJobMock: ReturnType<typeof vi.fn>;
  let runAgentMock: Mock<typeof runAgent>;
  let runAgentStreamingMock: Mock<typeof runAgentStreaming>;
  let resolveCortexAgyHookScriptMock: Mock<() => string | null>;
  let handleChatJobMock: ReturnType<typeof vi.fn>;
  let processExitSpy: MockInstance<typeof process.exit>;
  let processOnceSpy: MockInstance<typeof process.once>;
  let fakePower: ReturnType<typeof makeFakePowerPort>;
  const signalHandlers = new Map<string, () => void>();

  beforeEach(() => {
    vi.clearAllMocks();
    signalHandlers.clear();
    fakePower = makeFakePowerPort();

    mockTelegram = makeMockTelegram();
    mockQueues = makeMockQueues();
    mockSkillWatcher = makeMockSkillWatcher();
    mockScheduler = makeMockScheduler();
    mockWorkers = makeMockWorkers();
    mockSessionStore = makeMockSessionStore();
    mockDisconnectRedis = vi.fn().mockResolvedValue(undefined);

    loadConfigMock = vi.fn().mockReturnValue({ ok: true, value: mockConfig });
    createTelegramMock = vi.fn().mockReturnValue(mockTelegram);
    createQueuesMock = vi.fn().mockReturnValue(mockQueues);
    createSkillWatcherMock = vi.fn().mockReturnValue(mockSkillWatcher);
    createSchedulerMock = vi.fn().mockReturnValue(mockScheduler);
    createWorkersMock = vi.fn<typeof createWorkers>().mockReturnValue(mockWorkers);
    importScriptModuleMock = vi
      .fn<typeof importScriptModule>()
      .mockResolvedValue({ run: async () => ({ kind: 'silent' }) });
    createSessionStoreMock = vi.fn().mockReturnValue({
      sessionStore: mockSessionStore,
      disconnect: mockDisconnectRedis,
    });
    mockNotebookLM = makeMockNotebookLM();
    createNotebookLMMock = vi.fn().mockResolvedValue(mockNotebookLM.adapter);
    handlePodcastJobMock = vi.fn().mockResolvedValue({ ok: true, response: 'podcast ready' });
    handleScheduledJobMock = vi.fn().mockResolvedValue({ kind: 'skipped', reason: 'test' });
    handleResearchJobMock = vi.fn().mockResolvedValue({ hubPath: null, topic: 'test' });
    runAgentMock = vi.fn<typeof runAgent>().mockResolvedValue(AGENT_SUCCESS);
    runAgentStreamingMock = vi.fn<typeof runAgentStreaming>().mockResolvedValue(AGENT_SUCCESS);
    resolveCortexAgyHookScriptMock = vi.fn<() => string | null>().mockReturnValue(null);
    handleChatJobMock = vi.fn().mockResolvedValue({ ok: true, response: '' });

    processExitSpy = vi.spyOn(process, 'exit').mockImplementation((code): never => {
      throw new Error(`process.exit(${code})`);
    });

    processOnceSpy = vi.spyOn(process, 'once').mockImplementation((event, handler) => {
      if (typeof event === 'string') {
        signalHandlers.set(event, handler as () => void);
      }
      return process;
    });
  });

  afterEach(() => {
    processExitSpy.mockRestore();
    processOnceSpy.mockRestore();
  });

  const mockQuotaTracker = {
    hasQuota: vi.fn().mockResolvedValue(true),
    getRemaining: vi.fn().mockResolvedValue(50),
    getUsed: vi.fn().mockResolvedValue(0),
    increment: vi.fn().mockResolvedValue(undefined),
  };
  const mockQuotaDisconnect = vi.fn().mockResolvedValue(undefined);

  function makeDeps(): BootstrapDeps {
    return {
      loadConfigFn: loadConfigMock,
      createTelegramAdapterFn: createTelegramMock,
      createQueuesFn: createQueuesMock,
      createSkillWatcherFn: createSkillWatcherMock,
      createSchedulerFn: createSchedulerMock,
      createWorkersFn: createWorkersMock,
      importScriptModuleFn: importScriptModuleMock,
      runAgentFn: runAgentMock,
      runAgentStreamingFn: runAgentStreamingMock,
      resolveCortexAgyHookScriptFn: resolveCortexAgyHookScriptMock,
      handleChatJobFn: handleChatJobMock,
      handleScheduledJobFn: handleScheduledJobMock,
      handleReminderJobFn: vi.fn().mockResolvedValue({ ok: true, response: '' }),
      handleRecurringReminderJobFn: vi.fn().mockResolvedValue({ ok: true, response: '' }),
      handleResearchJobFn: handleResearchJobMock,
      handlePodcastJobFn: handlePodcastJobMock,
      createNotebookLMAdapterFn: createNotebookLMMock,
      createSessionStoreFn: createSessionStoreMock,
      createQuotaTrackerFn: vi
        .fn()
        .mockReturnValue({ tracker: mockQuotaTracker, disconnect: mockQuotaDisconnect }),
      createWorkstationPowerPortFn: () => fakePower.port,
      runMergeDeskListFn: vi.fn().mockResolvedValue({
        ok: true,
        stdout: 'reclaw#65 (0d) feat(prs): waits for your answer\n',
      }),
      withBankLedgerFn: vi.fn(async (work) =>
        work({
          consents: () => [],
          accounts: () => [],
          latestBalances: () => null,
        } as never),
      ),
      withBankPortsFn: vi.fn(async (work) =>
        work({
          ledger: {
            consents: () => [],
            accounts: () => [],
            latestBalances: () => null,
          } as never,
          gateway: {} as never,
          now: () => new Date('2027-01-01T11:30:00Z'),
        }),
      ),
    };
  }

  /** Bootstrap deps over `config` instead of the default test config. */
  function makeDepsWithConfig(config: AppConfig): BootstrapDeps {
    loadConfigMock.mockReturnValue({ ok: true, value: config });
    return makeDeps();
  }

  /** The deps bootstrap handed to the (injected) createWorkers. */
  function capturedWorkerDeps(): Parameters<typeof createWorkers>[0] {
    const call = createWorkersMock.mock.calls[0];
    if (call === undefined) throw new Error('createWorkers was not called');
    return call[0];
  }

  /** The onFatalError callback bootstrap handed to the Telegram adapter. */
  function capturedOnFatalError(): (err: unknown) => void {
    const call = createTelegramMock.mock.calls[0] as Parameters<typeof createTelegramAdapter>;
    if (call === undefined) throw new Error('Telegram adapter was not created');
    const { onFatalError } = call[0];
    if (onFatalError === undefined) throw new Error('No onFatalError was wired');
    return onFatalError;
  }

  /** The adapter the podcast handler received on its `n`th call. */
  function podcastNotebookLM(n: number): unknown {
    return (handlePodcastJobMock.mock.calls[n]?.[1] as { notebookLM: unknown }).notebookLM;
  }

  it('calls loadConfig', async () => {
    await bootstrap(makeDeps());
    expect(loadConfigMock).toHaveBeenCalledOnce();
  });

  it('creates telegram adapter with token', async () => {
    await bootstrap(makeDeps());
    expect(createTelegramMock).toHaveBeenCalledWith(
      expect.objectContaining({ token: mockConfig.telegramToken }),
    );
  });

  it('creates queues with redis config', async () => {
    await bootstrap(makeDeps());
    expect(createQueuesMock).toHaveBeenCalledWith({
      host: mockConfig.redisHost,
      port: mockConfig.redisPort,
    });
  });

  it('creates session store with redis config', async () => {
    await bootstrap(makeDeps());
    expect(createSessionStoreMock).toHaveBeenCalledWith({
      host: mockConfig.redisHost,
      port: mockConfig.redisPort,
    });
  });

  it('creates skill watcher with skillsDir', async () => {
    await bootstrap(makeDeps());
    expect(createSkillWatcherMock).toHaveBeenCalledWith(mockConfig.skillsDir);
  });

  it('creates scheduler with enqueueScheduled, isJobKnown, and isJobCompleted', async () => {
    await bootstrap(makeDeps());
    expect(createSchedulerMock).toHaveBeenCalledWith(
      mockQueues.enqueueScheduled,
      mockQueues.isScheduledJobKnown,
      mockQueues.isScheduledJobCompleted,
    );
  });

  it('creates workers', async () => {
    await bootstrap(makeDeps());
    expect(createWorkersMock).toHaveBeenCalledOnce();
  });

  it('starts workers without draining accepted chat work', async () => {
    await bootstrap(makeDeps());
    expect(mockWorkers.start).toHaveBeenCalledOnce();
    expect(mockQueues.chat.drain).not.toHaveBeenCalled();
    expect(mockQueues.chat.clean).not.toHaveBeenCalled();
  });

  it('does not open Telegram ingress until worker readiness resolves', async () => {
    let releaseWorkers: (() => void) | undefined;
    mockWorkers.start.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        releaseWorkers = resolve;
      }),
    );

    const bootstrapping = bootstrap(makeDeps());
    await vi.waitFor(() => expect(mockWorkers.start).toHaveBeenCalledOnce());
    expect(mockTelegram.start).not.toHaveBeenCalled();

    releaseWorkers?.();
    await bootstrapping;
    expect(mockTelegram.start).toHaveBeenCalledOnce();
  });

  it('fails bootstrap without opening Telegram ingress when workers cannot start', async () => {
    mockWorkers.start.mockRejectedValueOnce(new Error('workers unavailable'));

    await expect(bootstrap(makeDeps())).rejects.toThrow('workers unavailable');
    expect(mockTelegram.start).not.toHaveBeenCalled();
  });

  it('starts skill watcher', async () => {
    await bootstrap(makeDeps());
    expect(mockSkillWatcher.start).toHaveBeenCalledOnce();
  });

  it('starts telegram bot', async () => {
    await bootstrap(makeDeps());
    expect(mockTelegram.start).toHaveBeenCalledOnce();
  });

  it('registers SIGTERM and SIGINT handlers', async () => {
    await bootstrap(makeDeps());
    expect(signalHandlers.has('SIGTERM')).toBe(true);
    expect(signalHandlers.has('SIGINT')).toBe(true);
  });

  it('registers onMessage handler on telegram', async () => {
    await bootstrap(makeDeps());
    expect(mockTelegram.onMessage).toHaveBeenCalledOnce();
  });

  it('registers onRegistryChange on skill watcher', async () => {
    await bootstrap(makeDeps());
    expect(mockSkillWatcher.onRegistryChange).toHaveBeenCalledOnce();
  });

  describe('skill watcher onChange triggers scheduler.reconcile', () => {
    it('reconciles scheduler when registry changes', async () => {
      await bootstrap(makeDeps());
      const registry = new Map() as SkillRegistry;
      mockSkillWatcher._triggerChange(registry);
      expect(mockScheduler.reconcile).toHaveBeenCalledWith(registry);
    });

    it('names a skill with an inert fallback once, not on every reload', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const inertWarnings = () =>
        warn.mock.calls.filter(([line]) => String(line).includes('no fallback on another backend'));
      const parsed = parseSkillConfig(
        'name: x\npromptTemplate: x\npermissionProfile: scheduled\nfallback: { backend: claude, model: sonnet }',
        'inert-skill.yaml',
      );
      if (!parsed.ok) throw new Error(parsed.error);
      const inert = skillRegistryFromList([parsed.value]);
      await bootstrap(makeDeps());

      mockSkillWatcher._triggerChange(inert);
      mockSkillWatcher._triggerChange(inert);
      expect(inertWarnings()).toEqual([[expect.stringContaining('inert-skill')]]);

      // Fixed, then broken again: worth saying again.
      mockSkillWatcher._triggerChange(new Map());
      mockSkillWatcher._triggerChange(inert);
      expect(inertWarnings()).toHaveLength(2);
    });

    it('scopes inert Pi fallbacks to the service provider', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const skill = (id: string, model: string) => {
        const parsed = parseSkillConfig(
          `name: x\npromptTemplate: x\npermissionProfile: scheduled\nbackend: pi\nfallback: { backend: pi, model: "${model}" }`,
          `${id}.yaml`,
        );
        if (!parsed.ok) throw new Error(parsed.error);
        return parsed.value;
      };
      const registry = skillRegistryFromList([
        skill('same-provider', 'github-copilot/claude-opus-5.5'),
        skill('other-provider', 'desktop-vllm/deepseek-v4.1-flash-1214-duo-tp2:max'),
      ]);
      await bootstrap(
        makeDepsWithConfig({ ...mockConfig, agentBackend: 'pi', piProvider: 'github-copilot' }),
      );

      mockSkillWatcher._triggerChange(registry);

      const inertWarnings = warn.mock.calls.filter(([line]) =>
        String(line).includes('no fallback on another backend or provider'),
      );
      expect(inertWarnings).toEqual([[expect.stringContaining('same-provider')]]);
    });

    it('runs the scripts of the start, and schedules one that comes later only after a restart', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const skill = (id: string) => {
        const parsed = parseSkillConfig(
          `name: x\nschedule: "0 9 * * 4"\npermissionProfile: scheduled\nscript: ${id}.ts`,
          `${id}.yaml`,
        );
        if (!parsed.ok) throw new Error(parsed.error);
        return parsed.value;
      };
      const atStart = skillRegistryFromList([skill('bank')]);
      const updated = skillRegistryFromList([skill('bank'), skill('food-plan')]);
      await bootstrap(makeDeps());
      mockSkillWatcher._triggerChange(atStart);
      mockSkillWatcher._triggerChange(updated);
      mockSkillWatcher._triggerChange(updated);

      expect(mockScheduler.reconcile.mock.calls).toEqual([[atStart], [atStart], [atStart]]);
      expect(importScriptModuleMock.mock.calls).toEqual([['/workspace/skills/bank.ts']]);
      expect(
        warn.mock.calls.filter(([line]) => String(line).includes('wait for a restart')),
      ).toEqual([[expect.stringContaining('food-plan')]]);

      await capturedWorkerDeps().scheduledHandler(SCHEDULED_JOB);
      const { importScriptModule } = handleScheduledJobMock.mock.calls[0]?.[1] as Parameters<
        typeof handleScheduledJob
      >[1];
      await expect(importScriptModule('/workspace/skills/bank.ts')).resolves.toBeDefined();
      await expect(importScriptModule('/workspace/skills/food-plan.ts')).rejects.toThrow(
        'restart reclaw',
      );
    });
  });

  describe('telegram onMessage enqueues chat job', () => {
    it('enqueues chat job when message received', async () => {
      await bootstrap(makeDeps());
      mockTelegram._triggerMessage({
        userId: AUTHORIZED_USER_ID,
        chatId: 99988877,
        text: 'Hello agent',
      });
      await new Promise((r) => setTimeout(r, 0));
      expect(mockQueues.enqueueChat).toHaveBeenCalledOnce();
    });

    it('enqueued chat job has correct kind, userId, text, chatId', async () => {
      await bootstrap(makeDeps());
      mockTelegram._triggerMessage({
        userId: AUTHORIZED_USER_ID,
        chatId: 99988877,
        text: 'Test message',
      });
      await new Promise((r) => setTimeout(r, 0));

      const enqueuedJob = mockQueues.enqueueChat.mock.calls[0]?.[0];
      expect(enqueuedJob).toBeDefined();
      expect(enqueuedJob?.kind).toBe('chat');
      expect(enqueuedJob?.id).toBe('telegram:7001:chat');
      expect(enqueuedJob?.userId).toBe(AUTHORIZED_USER_ID);
      expect(enqueuedJob?.text).toBe('Test message');
      expect(enqueuedJob?.chatId).toBe(99988877);
    });

    it('does not enqueue for invalid userId (0)', async () => {
      await bootstrap(makeDeps());
      await mockTelegram._triggerMessage({
        userId: 0, // invalid — fails makeTelegramUserId validation
        chatId: 123,
        text: 'Hello',
      });
      expect(mockQueues.enqueueChat).not.toHaveBeenCalled();
    });

    it('propagates enqueue failure to the Telegram acknowledgement boundary', async () => {
      mockQueues.enqueueChat.mockRejectedValueOnce(new Error('redis unavailable'));
      await bootstrap(makeDeps());

      await expect(
        mockTelegram._triggerMessage({
          userId: AUTHORIZED_USER_ID,
          chatId: 99988877,
          text: 'Do not lose this',
        }),
      ).rejects.toThrow('redis unavailable');
    });
  });

  describe('/new command', () => {
    it('clears session and sends confirmation', async () => {
      await bootstrap(makeDeps());
      mockTelegram._triggerMessage({
        userId: AUTHORIZED_USER_ID,
        chatId: 99988877,
        text: '/new',
      });
      await new Promise((r) => setTimeout(r, 10));

      expect(mockSessionStore.advance).toHaveBeenCalledWith(
        99988877,
        expect.stringMatching(/^telegram:/),
        { kind: 'fresh', backend: 'claude' },
        expect.any(String),
      );
      expect(mockTelegram.sendMessage).toHaveBeenCalledWith(
        99988877,
        'Conversation reset. Next message starts a fresh generation.',
      );
      expect(mockQueues.enqueueChat).not.toHaveBeenCalled();
    });
  });

  describe('graceful shutdown', () => {
    it('returns a shutdown function', async () => {
      const shutdown = await bootstrap(makeDeps());
      expect(typeof shutdown).toBe('function');
    });

    it('shutdown stops ingress and producers before draining workers', async () => {
      const shutdown = await bootstrap(makeDeps());
      await shutdown();
      expect(mockWorkers.stop).toHaveBeenCalledOnce();
      expect(mockScheduler.stop).toHaveBeenCalledOnce();
      expect(mockSkillWatcher.stop).toHaveBeenCalledOnce();
      expect(mockTelegram.stop).toHaveBeenCalledOnce();

      const workerStopOrder = mockWorkers.stop.mock.invocationCallOrder[0];
      const producerStopOrders = [
        mockScheduler.stop.mock.invocationCallOrder[0],
        mockSkillWatcher.stop.mock.invocationCallOrder[0],
        mockTelegram.stop.mock.invocationCallOrder[0],
      ];
      if (
        workerStopOrder === undefined ||
        producerStopOrders.some((order) => order === undefined)
      ) {
        throw new Error('Expected every shutdown participant to be called');
      }
      for (const producerStopOrder of producerStopOrders) {
        expect(producerStopOrder).toBeLessThan(workerStopOrder);
      }
    });

    it('concurrent shutdown calls share one completion promise', async () => {
      const shutdown = await bootstrap(makeDeps());
      const first = shutdown();
      const second = shutdown();

      expect(second).toBe(first);
      await Promise.all([first, second]);
      expect(mockTelegram.stop).toHaveBeenCalledOnce();
      expect(mockWorkers.stop).toHaveBeenCalledOnce();
    });

    it('shutdown closes queues', async () => {
      const shutdown = await bootstrap(makeDeps());
      await shutdown();
      expect(mockQueues.chat.close).toHaveBeenCalledOnce();
      expect(mockQueues.scheduled.close).toHaveBeenCalledOnce();
      expect(mockQueues.reminder.close).toHaveBeenCalledOnce();
      expect(mockQueues.research.close).toHaveBeenCalledOnce();
      expect(mockQueues.podcast.close).toHaveBeenCalledOnce();
      expect(mockQueues.delivery.close).toHaveBeenCalledOnce();
    });

    it('shutdown disconnects Redis session client', async () => {
      const shutdown = await bootstrap(makeDeps());
      await shutdown();
      expect(mockDisconnectRedis).toHaveBeenCalledOnce();
    });

    it('SIGTERM triggers shutdown', async () => {
      await bootstrap(makeDeps());
      // Use non-throwing mock so .catch doesn't re-trigger process.exit
      processExitSpy.mockImplementation(() => undefined as never);
      const sigtermHandler = signalHandlers.get('SIGTERM');
      expect(sigtermHandler).toBeDefined();
      sigtermHandler?.();
      await new Promise((r) => setTimeout(r, 50));
      expect(mockWorkers.stop).toHaveBeenCalledOnce();
      expect(processExitSpy).toHaveBeenCalledWith(0);
    });

    it('SIGINT triggers shutdown', async () => {
      await bootstrap(makeDeps());
      // Use non-throwing mock so .catch doesn't re-trigger process.exit
      processExitSpy.mockImplementation(() => undefined as never);
      const sigintHandler = signalHandlers.get('SIGINT');
      expect(sigintHandler).toBeDefined();
      sigintHandler?.();
      await new Promise((r) => setTimeout(r, 50));
      expect(mockWorkers.stop).toHaveBeenCalledOnce();
      expect(processExitSpy).toHaveBeenCalledWith(0);
    });
  });

  describe('config failure exits process', () => {
    it('calls process.exit(1) when loadConfig fails', async () => {
      const deps = makeDeps();
      loadConfigMock.mockReturnValue({ ok: false, error: 'Missing TELEGRAM_TOKEN' });
      await expect(bootstrap(deps)).rejects.toThrow('process.exit(1)');
      expect(processExitSpy).toHaveBeenCalledWith(1);
    });
  });

  describe('reply-to-message routing', () => {
    it('pre-loads session when replying to a message with saved session', async () => {
      mockSessionStore.getMessageReference.mockResolvedValue({
        schemaVersion: 1,
        backend: 'claude',
        sessionId: 'sess-watchdog-1',
      });
      await bootstrap(makeDeps());
      mockTelegram._triggerMessage({
        userId: AUTHORIZED_USER_ID,
        chatId: 99988877,
        text: 'flush the dead-letter queue',
        replyContext: {
          kind: 'text',
          messageId: 500,
          author: 'assistant',
          text: 'Scheduled job failed',
          truncated: false,
        },
      });
      await new Promise((r) => setTimeout(r, 50));

      expect(mockSessionStore.getMessageReference).toHaveBeenCalledWith(99988877, 500);
      expect(mockSessionStore.advance).toHaveBeenCalledWith(
        99988877,
        expect.any(String),
        { kind: 'resume', backend: 'claude', sessionId: 'sess-watchdog-1' },
        expect.any(String),
      );
      // Should still enqueue the chat job
      expect(mockQueues.enqueueChat).toHaveBeenCalledOnce();
    });

    it('does not pre-load session when reply-to message has no saved session', async () => {
      mockSessionStore.getMessageReference.mockResolvedValue(null);
      await bootstrap(makeDeps());
      mockTelegram._triggerMessage({
        userId: AUTHORIZED_USER_ID,
        chatId: 99988877,
        text: 'some reply',
        replyContext: {
          kind: 'text',
          messageId: 999,
          author: 'assistant',
          text: 'Earlier notification',
          truncated: false,
        },
      });
      await new Promise((r) => setTimeout(r, 50));

      expect(mockSessionStore.getMessageReference).toHaveBeenCalledWith(99988877, 999);
      expect(mockSessionStore.advance).not.toHaveBeenCalled();
      // Should still enqueue the chat job
      expect(mockQueues.enqueueChat).toHaveBeenCalledOnce();
    });

    it('enqueues chat job normally when message is not a reply', async () => {
      await bootstrap(makeDeps());
      mockTelegram._triggerMessage({
        userId: AUTHORIZED_USER_ID,
        chatId: 99988877,
        text: 'normal message',
      });
      await new Promise((r) => setTimeout(r, 50));

      expect(mockSessionStore.getMessageReference).not.toHaveBeenCalled();
      expect(mockQueues.enqueueChat).toHaveBeenCalledOnce();
    });
  });

  describe('/mail wiring', () => {
    const askWithoutQuestion = async (): Promise<string> => {
      mockTelegram._triggerMessage({ userId: AUTHORIZED_USER_ID, chatId: 1, text: '/mail' });
      await vi.waitFor(() =>
        expect(mockTelegram.sendMessage).toHaveBeenCalledWith(1, expect.any(String)),
      );
      return String(mockTelegram.sendMessage.mock.calls.find((call) => call[0] === 1)?.[1]);
    };

    it('is on with a complete Gmail OAuth client', async () => {
      const deps = makeDeps();
      const config = loadConfigMock();
      loadConfigMock.mockReturnValue({
        ok: true,
        value: {
          ...(config.ok ? config.value : {}),
          gmailClient: { clientId: 'id', clientSecret: 's' },
        },
      });
      await bootstrap(deps);
      expect(await askWithoutQuestion()).toContain('Usage: /mail');
    });

    it('is off without one', async () => {
      await bootstrap(makeDeps());
      expect(await askWithoutQuestion()).toContain('not set up');
    });
  });

  describe('Fugue reviews wiring', () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    it('shows an open review to the authorized user, sends the decision, and stops asking at shutdown', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const review = { runId: 'run-1', opening: 'opening-1', openUntil: 0 };
      const whole = { ...review, dagId: 'd', nodeId: 'n', prompt: 'Send this?', actsAs: 'nobody' };
      const fetched = vi.fn(async (url: string) =>
        Response.json({
          data: url.endsWith('/reviews')
            ? { reviews: [review] }
            : { ...whole, outcome: 'accepted' },
        }),
      );
      vi.stubGlobal('fetch', fetched);
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});
      const kept = new Map<string, ShownReview>();
      const deps = makeDeps();
      loadConfigMock.mockReturnValue({
        ok: true,
        value: {
          ...mockConfig,
          fugue: fugueAccessSchema.parse({ url: 'https://fugue.example', token: 'fgt_x' }),
        },
      });
      const shutdown = await bootstrap({
        ...deps,
        createShownReviewsFn: () => ({
          all: async () => [...kept.values()],
          find: async (token) => kept.get(token) ?? null,
          save: async (shown) => {
            kept.set(shown.token, shown);
          },
          remove: async (token) => {
            kept.delete(token);
          },
        }),
      });
      await vi.waitFor(() =>
        expect(mockTelegram.sendMessage).toHaveBeenCalledWith(
          AUTHORIZED_USER_ID,
          expect.stringContaining('Send this?'),
          expect.objectContaining({ plain: true }),
        ),
      );
      const buttons = mockTelegram.sendMessage.mock.calls.flatMap(
        ([, , options]) => options?.buttons ?? [],
      );
      const [press] = mockTelegram.onButtonPressed.mock.calls[0] ?? [];
      const [reply] = mockTelegram.onReply.mock.calls[0] ?? [];
      const lost = { messageId: -1, text: WHY_QUESTION };
      expect(await reply?.(AUTHORIZED_USER_ID, lost, 'no')).toBe(NOT_KNOWN);
      expect(await press?.(AUTHORIZED_USER_ID, buttons[0]?.callbackData)).toBe('Approved.');
      expect(fetched).toHaveBeenLastCalledWith(
        'https://fugue.example/runs/run-1/approve',
        expect.objectContaining({ method: 'POST' }),
      );
      expect(info).toHaveBeenCalledWith('[main] Fugue reviews: on (https://fugue.example)');
      expect(info.mock.calls.flat().join()).not.toContain('fgt_x');
      info.mockRestore();
      await shutdown();
      expect(fetched).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetched).toHaveBeenCalledTimes(3);
    });

    it('is off without a Fugue host, and its buttons and replies are nobody’s', async () => {
      await bootstrap(makeDeps());
      const [press] = mockTelegram.onButtonPressed.mock.calls[0] ?? [];
      const [reply] = mockTelegram.onReply.mock.calls[0] ?? [];
      const about = { messageId: -1, text: WHY_QUESTION };
      expect(await press?.(AUTHORIZED_USER_ID, 'fugue:show:AAAAAAAAAAAAAAAA')).toBeUndefined();
      expect(await reply?.(AUTHORIZED_USER_ID, about, 'no')).toBeUndefined();
    });
  });

  describe('tmux wiring', () => {
    it('takes its own buttons and replies, in the chats of authorized users only', async () => {
      await bootstrap(makeDeps());
      const [press] = mockTelegram.onButtonPressed.mock.calls[0] ?? [];
      const [reply] = mockTelegram.onReply.mock.calls[0] ?? [];
      const about = { messageId: -1, text: '🖥 tmux · Session 0' };
      expect(await press?.(-100, 'tmux:all')).toBe(ONLY_IN_PRIVATE);
      expect(await reply?.(-100, about, 'hello')).toBe(ONLY_IN_PRIVATE);
      expect(await reply?.(AUTHORIZED_USER_ID, about, 'hello')).toBe(WHICH_PANE);
    });

    it.each([
      ['on', 2],
      ['off', 0],
    ] as const)(
      'watches the agents when notices are %s, until it stops',
      async (tmuxNotices, looks) => {
        const panes = vi.fn(async () => ok([]));
        const createTmuxFn = () => ({
          panes,
          capture: async () => ok(''),
          paste: async () => ok(undefined),
          pressEnter: async () => ok(undefined),
          pressArrows: async () => ok(undefined),
        });
        const deps = makeDepsWithConfig({ ...mockConfig, tmuxNotices });
        vi.useFakeTimers();
        try {
          const stop = await bootstrap({ ...deps, createTmuxFn });
          await vi.advanceTimersByTimeAsync(10_000);
          expect(panes).toHaveBeenCalledTimes(looks);
          await stop();
          await vi.advanceTimersByTimeAsync(60_000);
          expect(panes).toHaveBeenCalledTimes(looks);
        } finally {
          vi.useRealTimers();
        }
      },
    );
  });

  describe('merge-desk /prs wiring', () => {
    it.each(['/prs', '/pr'])(
      'routes %s in an authorized private chat, without an agent',
      async (text) => {
        await bootstrap(makeDeps());
        await mockTelegram._triggerMessage({
          userId: AUTHORIZED_USER_ID,
          chatId: AUTHORIZED_USER_ID,
          text,
        });

        await vi.waitFor(() =>
          expect(mockTelegram.sendChunkedMessage).toHaveBeenCalledWith(
            AUTHORIZED_USER_ID,
            ['1 open pull request:\n\nreclaw#65 (0d) feat(prs): waits for your answer'],
            { plain: true, noPreview: true },
          ),
        );
        expect(mockQueues.enqueueChat).not.toHaveBeenCalled();
      },
    );

    it('refuses /prs in a chat that is not an authorized user chat', async () => {
      const runMergeDeskListFn = vi.fn();
      await bootstrap({ ...makeDeps(), runMergeDeskListFn });
      await mockTelegram._triggerMessage({
        userId: AUTHORIZED_USER_ID,
        chatId: 99988877,
        text: '/prs',
      });

      await vi.waitFor(() =>
        expect(mockTelegram.sendMessage).toHaveBeenCalledWith(
          99988877,
          'Pull requests are listed only in your own chat with me.',
          { plain: true, noPreview: true },
        ),
      );
      expect(runMergeDeskListFn).not.toHaveBeenCalled();
    });

    it('forwards the injected merge-desk reader to scheduled host inputs', async () => {
      const runMergeDeskListFn = vi
        .fn()
        .mockResolvedValue({ ok: true, stdout: 'reclaw#65 (0d) waits\n' });
      await bootstrap({ ...makeDeps(), runMergeDeskListFn });
      await capturedWorkerDeps().scheduledHandler(SCHEDULED_JOB);
      const handlerDeps = handleScheduledJobMock.mock.calls[0]?.[1] as Parameters<
        typeof handleScheduledJob
      >[1];
      if (handlerDeps.resolveHostInputs === undefined) {
        throw new Error('bootstrap wired no resolveHostInputs');
      }

      const result = await handlerDeps.resolveHostInputs(['merge-desk-list'], {
        workspacePath: '/workspace',
        now: new Date('2027-01-01T00:00:00.000Z'),
        skillId: 'morning-briefing' as SkillId,
        timezone: 'Europe/Copenhagen',
      });

      expect(result).toEqual({ mergeDeskList: 'reclaw#65 (0d) waits' });
      expect(runMergeDeskListFn).toHaveBeenCalledOnce();
    });
  });

  describe('bank-desk /bank wiring', () => {
    it.each(['/bank', '/bank status', '/bank sync'])(
      'routes %s in an authorized private chat, without an agent',
      async (text) => {
        await bootstrap(makeDeps());
        await mockTelegram._triggerMessage({
          userId: AUTHORIZED_USER_ID,
          chatId: AUTHORIZED_USER_ID,
          text,
        });

        await vi.waitFor(() =>
          expect(mockTelegram.sendChunkedMessage).toHaveBeenCalledWith(
            AUTHORIZED_USER_ID,
            [expect.stringContaining('No')],
            { plain: true, noPreview: true },
          ),
        );
        expect(mockQueues.enqueueChat).not.toHaveBeenCalled();
      },
    );

    it('refuses /bank in a chat that is not an authorized user chat', async () => {
      const withBankPortsFn = vi.fn();
      await bootstrap({ ...makeDeps(), withBankPortsFn });
      await mockTelegram._triggerMessage({
        userId: AUTHORIZED_USER_ID,
        chatId: 99988877,
        text: '/bank sync',
      });

      await vi.waitFor(() =>
        expect(mockTelegram.sendMessage).toHaveBeenCalledWith(
          99988877,
          'Bank commands work only in your own chat with me.',
          { plain: true, noPreview: true },
        ),
      );
      expect(withBankPortsFn).not.toHaveBeenCalled();
    });
  });

  describe('power wiring', () => {
    it('routes /power in an authorized private chat, without an agent', async () => {
      await bootstrap(makeDeps());
      await mockTelegram._triggerMessage({
        userId: AUTHORIZED_USER_ID,
        chatId: AUTHORIZED_USER_ID,
        text: '/power status',
      });

      await vi.waitFor(() =>
        expect(mockTelegram.sendMessage).toHaveBeenCalledWith(
          AUTHORIZED_USER_ID,
          expect.stringContaining('Workstation: 237.0 W'),
          expect.objectContaining({ plain: true, noPreview: true }),
        ),
      );
      expect(mockQueues.enqueueChat).not.toHaveBeenCalled();
    });

    it('refuses /power in a chat that is not an authorized user chat', async () => {
      await bootstrap(makeDeps());
      await mockTelegram._triggerMessage({
        userId: AUTHORIZED_USER_ID,
        chatId: 99988877,
        text: '/power',
      });

      await vi.waitFor(() =>
        expect(mockTelegram.sendMessage).toHaveBeenCalledWith(
          99988877,
          'Workstation power is controlled only in your own chat with me.',
          { plain: true, noPreview: true },
        ),
      );
    });

    it('dispatches a power:confirm button press in the authorized chat', async () => {
      await bootstrap(makeDeps());
      await mockTelegram._triggerMessage({
        userId: AUTHORIZED_USER_ID,
        chatId: AUTHORIZED_USER_ID,
        text: '/power off --force',
      });
      const buttons = mockTelegram.sendMessage.mock.calls.flatMap(
        ([, , options]) => options?.buttons ?? [],
      );
      const confirm = buttons.find((button) =>
        String(button?.callbackData).startsWith('power:confirm:'),
      );
      if (confirm === undefined) throw new Error('confirmation button was not sent');
      const [press] = mockTelegram.onButtonPressed.mock.calls[0] ?? [];

      expect(await press?.(AUTHORIZED_USER_ID, confirm.callbackData)).toBe(
        'Cutting workstation power…',
      );
      await vi.waitFor(() => expect(fakePower.relayCalls).toEqual([false]));
      await vi.waitFor(() =>
        expect(mockTelegram.sendMessage).toHaveBeenCalledWith(
          AUTHORIZED_USER_ID,
          'Relay opened (hard power loss).',
          expect.objectContaining({ plain: true, noPreview: true }),
        ),
      );
    });

    it('dispatches a power:cancel button press in the authorized chat', async () => {
      await bootstrap(makeDeps());
      await mockTelegram._triggerMessage({
        userId: AUTHORIZED_USER_ID,
        chatId: AUTHORIZED_USER_ID,
        text: '/power off --force',
      });
      const buttons = mockTelegram.sendMessage.mock.calls.flatMap(
        ([, , options]) => options?.buttons ?? [],
      );
      const cancel = buttons.find((button) =>
        String(button?.callbackData).startsWith('power:cancel:'),
      );
      if (cancel === undefined) throw new Error('cancel button was not sent');
      const [press] = mockTelegram.onButtonPressed.mock.calls[0] ?? [];

      expect(await press?.(AUTHORIZED_USER_ID, cancel.callbackData)).toBe('Cancelled.');
      expect(fakePower.relayCalls).toEqual([]);
    });
  });

  describe('NotebookLM adapter wiring (AD-5)', () => {
    it('fails a NotebookLM job when no credentials are configured', async () => {
      await bootstrap(makeDeps());

      await expect(capturedWorkerDeps().podcastHandler(PODCAST_JOB)).rejects.toThrow(
        'NotebookLM adapter not configured',
      );
      expect(createNotebookLMMock).not.toHaveBeenCalled();
      expect(handlePodcastJobMock).not.toHaveBeenCalled();
    });

    it('prefers token auth over Google auto-login when both are configured', async () => {
      await bootstrap(
        makeDepsWithConfig({ ...mockConfig, ...TOKEN_CREDENTIALS, ...GOOGLE_CREDENTIALS }),
      );

      await capturedWorkerDeps().podcastHandler(PODCAST_JOB);

      expect(createNotebookLMMock).toHaveBeenCalledWith({
        kind: 'token',
        authToken: 'nlm-token',
        cookies: 'SID=abc',
      });
    });

    it('falls back to Google auto-login when the token pair is incomplete', async () => {
      await bootstrap(
        makeDepsWithConfig({
          ...mockConfig,
          notebooklmAuthToken: 'nlm-token',
          ...GOOGLE_CREDENTIALS,
        }),
      );

      await capturedWorkerDeps().podcastHandler(PODCAST_JOB);

      expect(createNotebookLMMock).toHaveBeenCalledWith({
        kind: 'google',
        email: 'agent@example.com',
        password: 'hunter2',
      });
    });

    it('creates the adapter once and reuses it for later jobs', async () => {
      await bootstrap(makeDepsWithConfig({ ...mockConfig, ...TOKEN_CREDENTIALS }));
      const { podcastHandler } = capturedWorkerDeps();

      await podcastHandler(PODCAST_JOB);
      await podcastHandler(PODCAST_JOB);

      expect(createNotebookLMMock).toHaveBeenCalledOnce();
      expect(podcastNotebookLM(1)).toBe(mockNotebookLM.adapter);
    });

    it('creates one adapter when two jobs need it before the first creation finishes', async () => {
      let finishCreation: (adapter: NotebookLMAdapter) => void = () => {};
      createNotebookLMMock.mockReturnValueOnce(
        new Promise((resolve) => {
          finishCreation = resolve;
        }),
      );
      await bootstrap(makeDepsWithConfig({ ...mockConfig, ...TOKEN_CREDENTIALS }));
      const { podcastHandler } = capturedWorkerDeps();

      const first = podcastHandler(PODCAST_JOB);
      const second = podcastHandler(PODCAST_JOB);
      await vi.waitFor(() => expect(createNotebookLMMock).toHaveBeenCalledOnce());
      finishCreation(mockNotebookLM.adapter);
      await Promise.all([first, second]);

      expect(createNotebookLMMock).toHaveBeenCalledOnce();
      expect(podcastNotebookLM(0)).toBe(mockNotebookLM.adapter);
      expect(podcastNotebookLM(1)).toBe(mockNotebookLM.adapter);
    });

    it('retries adapter creation on the next job after a failed creation', async () => {
      createNotebookLMMock.mockRejectedValueOnce(new Error('login failed'));
      await bootstrap(makeDepsWithConfig({ ...mockConfig, ...TOKEN_CREDENTIALS }));
      const { podcastHandler } = capturedWorkerDeps();

      await expect(podcastHandler(PODCAST_JOB)).rejects.toThrow('login failed');
      await podcastHandler(PODCAST_JOB);

      expect(createNotebookLMMock).toHaveBeenCalledTimes(2);
      expect(podcastNotebookLM(0)).toBe(mockNotebookLM.adapter);
    });

    it('disposes the created adapter at shutdown', async () => {
      const shutdown = await bootstrap(makeDepsWithConfig({ ...mockConfig, ...TOKEN_CREDENTIALS }));
      await capturedWorkerDeps().podcastHandler(PODCAST_JOB);

      await shutdown();

      expect(mockNotebookLM.dispose).toHaveBeenCalledOnce();
    });

    it('creates no adapter at shutdown when no job needed one', async () => {
      const shutdown = await bootstrap(makeDepsWithConfig({ ...mockConfig, ...TOKEN_CREDENTIALS }));

      await shutdown();

      expect(createNotebookLMMock).not.toHaveBeenCalled();
      expect(mockNotebookLM.dispose).not.toHaveBeenCalled();
    });
  });

  describe('Redis stores', () => {
    it('shutdown disconnects both injected Redis stores', async () => {
      const shutdown = await bootstrap(makeDeps());
      await shutdown();
      expect(mockDisconnectRedis).toHaveBeenCalledOnce();
      expect(mockQuotaDisconnect).toHaveBeenCalledOnce();
    });
  });

  describe('Telegram fatal-error relay', () => {
    it('a fatal polling error after bootstrap shuts down gracefully and exits 1, so systemd restarts it', async () => {
      await bootstrap(makeDeps());
      processExitSpy.mockImplementation(() => undefined as never);

      capturedOnFatalError()(new Error('polling conflict'));
      await vi.waitFor(() => expect(processExitSpy).toHaveBeenCalled());
      expect(processExitSpy.mock.calls).toEqual([[1]]);

      expect(mockWorkers.stop).toHaveBeenCalledOnce();
      expect(mockTelegram.stop).toHaveBeenCalledOnce();
      expect(mockQueues.chat.close).toHaveBeenCalledOnce();
      expect(mockDisconnectRedis).toHaveBeenCalledOnce();
    });

    it('a fatal polling error before shutdown is wired exits at once', async () => {
      let releaseWorkers: () => void = () => {};
      mockWorkers.start.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          releaseWorkers = resolve;
        }),
      );
      processExitSpy.mockImplementation(() => undefined as never);

      const bootstrapping = bootstrap(makeDeps());
      await vi.waitFor(() => expect(mockWorkers.start).toHaveBeenCalledOnce());
      capturedOnFatalError()(new Error('polling conflict'));

      expect(processExitSpy).toHaveBeenCalledWith(1);
      expect(mockWorkers.stop).not.toHaveBeenCalled();
      releaseWorkers();
      await bootstrapping;
    });
  });

  describe('authorized user ids', () => {
    it('exits before creating the Telegram adapter when an id is invalid', async () => {
      await expect(
        bootstrap(
          makeDepsWithConfig({ ...mockConfig, authorizedUserIds: [AUTHORIZED_USER_ID, 0] }),
        ),
      ).rejects.toThrow('process.exit(1)');

      expect(processExitSpy).toHaveBeenCalledWith(1);
      expect(createTelegramMock).not.toHaveBeenCalled();
    });
  });

  describe('agent runs resolve backend and model before the injected runner', () => {
    const piConfig: AppConfig = {
      ...mockConfig,
      agentBackend: 'pi',
      piProvider: 'vllm',
      piModel: 'chat-model',
    };

    /** Bootstrap over `config`, then run the scheduled agent bootstrap hands to the scheduled job handler. */
    async function runScheduledAgent(
      config: AppConfig,
      overrides: Partial<AgentOptions> = {},
    ): Promise<void> {
      await bootstrap(makeDepsWithConfig(config));

      await capturedWorkerDeps().scheduledHandler(SCHEDULED_JOB);
      const handlerDeps = handleScheduledJobMock.mock.calls[0]?.[1] as Parameters<
        typeof handleScheduledJob
      >[1];
      await handlerDeps.runAgent({
        cwd: '/workspace',
        prompt: 'briefing',
        allowedTools: [],
        timeoutMs: 1_000,
        ...overrides,
      });
    }

    /** The options the scheduled Pi run reached the backend runner with. */
    async function scheduledRunOptions(config: AppConfig): Promise<unknown> {
      await runScheduledAgent(config);

      expect(runAgentMock).toHaveBeenCalledOnce();
      expect(runAgentMock.mock.calls[0]?.[0]).toMatchObject({ name: 'pi' });
      return runAgentMock.mock.calls[0]?.[1];
    }

    it('runs scheduled skills on the scheduled Pi model', async () => {
      const options = await scheduledRunOptions({ ...piConfig, piScheduledModel: 'cheap-model' });

      expect(options).toMatchObject({
        modelSelection: { provider: 'vllm', model: 'cheap-model' },
      });
    });

    it('runs scheduled skills on the chat Pi model when no scheduled model is set', async () => {
      const options = await scheduledRunOptions(piConfig);

      expect(options).toMatchObject({
        modelSelection: { provider: 'vllm', model: 'chat-model' },
      });
    });

    it('stores research summaries on the chat Pi model, not the scheduled one', async () => {
      await bootstrap(
        makeDepsWithConfig({ ...piConfig, ...TOKEN_CREDENTIALS, piScheduledModel: 'cheap-model' }),
      );

      await capturedWorkerDeps().researchHandler(RESEARCH_JOB);
      const { cortexRemember } = handleResearchJobMock.mock.calls[0]?.[1] as Parameters<
        typeof handleResearchJob
      >[1];
      if (cortexRemember === undefined) throw new Error('bootstrap wired no cortexRemember');
      await cortexRemember('summary of findings');

      expect(runAgentMock).toHaveBeenCalledOnce();
      expect(runAgentMock.mock.calls[0]?.[0]).toMatchObject({ name: 'pi' });
      expect(runAgentMock.mock.calls[0]?.[1]).toMatchObject({
        prompt: expect.stringContaining('summary of findings'),
        modelSelection: { provider: 'vllm', model: 'chat-model' },
        containment: { kind: 'none' },
        sessionKind: 'scheduled',
      });
    });

    it('never hands the Pi model to a run that pins the claude backend', async () => {
      await runScheduledAgent(piConfig, { backend: 'claude' });

      expect(runAgentMock).toHaveBeenCalledOnce();
      expect(runAgentMock.mock.calls[0]?.[0]).toMatchObject({ name: 'claude' });
      expect(runAgentMock.mock.calls[0]?.[1]).not.toHaveProperty('modelSelection');
    });

    it('gives agy its model and skills, and no other backend its model', async () => {
      const config: AppConfig = {
        ...mockConfig,
        agentBackend: 'agy',
        agyModel: 'gemini-helium-high',
        agySkills: ['/skills/vault'],
      };
      await runScheduledAgent(config);
      expect(runAgentMock.mock.calls[0]?.[0]).toMatchObject({ name: 'agy' });
      expect(runAgentMock.mock.calls[0]?.[1]).toMatchObject({
        modelSelection: { model: 'gemini-helium-high' },
        skillDirectories: ['/skills/vault'],
      });
      expect(runAgentMock.mock.calls[0]?.[1]).not.toHaveProperty('cortexAgyHookScript');

      runAgentMock.mockClear();
      handleScheduledJobMock.mockClear();
      await runScheduledAgent(config, { backend: 'claude' });
      expect(runAgentMock.mock.calls[0]?.[0]).toMatchObject({ name: 'claude' });
      expect(runAgentMock.mock.calls[0]?.[1]).not.toHaveProperty('modelSelection');
    });

    it('logs whether the cortex agy hook was found at startup', async () => {
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const hookScript = '/opt/cortex/hooks/scripts/agy-hook.sh';
        await bootstrap({
          ...makeDepsWithConfig({ ...mockConfig, agentBackend: 'agy' }),
          resolveCortexAgyHookScriptFn: () => hookScript,
        });
        expect(info).toHaveBeenCalledWith('[main] Agent backend: agy');
        expect(info).toHaveBeenCalledWith(
          `[main] Cortex agy PreInvocation hook enabled: ${hookScript}`,
        );
        expect(info).toHaveBeenCalledWith(
          '[main] Agent containment: none — a timed-out run only signals the agent process',
        );
        expect(info).toHaveBeenCalledWith('[main] Chat fallback: none');
        expect(warn.mock.calls.flat().join()).not.toContain('PreInvocation hook not found');

        info.mockClear();
        warn.mockClear();
        await bootstrap({
          ...makeDepsWithConfig({ ...mockConfig, agentBackend: 'agy' }),
          resolveCortexAgyHookScriptFn: () => null,
        });
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining('Cortex agy PreInvocation hook not found'),
        );
        expect(info.mock.calls.flat().join()).not.toContain('PreInvocation hook enabled');
      } finally {
        info.mockRestore();
        warn.mockRestore();
      }
    });

    it('resolves the cortex agy hook script per agy launch, and never passes it to other backends', async () => {
      const hookScript = '/opt/cortex/hooks/scripts/agy-hook.sh';
      const resolveHook = vi
        .fn<() => string | null>()
        .mockReturnValueOnce(hookScript)
        .mockReturnValueOnce(hookScript)
        .mockReturnValueOnce(null);
      await bootstrap({
        ...makeDepsWithConfig({ ...mockConfig, agentBackend: 'agy' }),
        resolveCortexAgyHookScriptFn: resolveHook,
      });
      await capturedWorkerDeps().scheduledHandler(SCHEDULED_JOB);
      const handlerDeps = handleScheduledJobMock.mock.calls[0]?.[1] as Parameters<
        typeof handleScheduledJob
      >[1];
      const base: AgentOptions = {
        cwd: '/workspace',
        prompt: 'briefing',
        allowedTools: [],
        timeoutMs: 1_000,
      };

      await handlerDeps.runAgent(base);
      expect(runAgentMock.mock.calls[0]?.[0]).toMatchObject({ name: 'agy' });
      expect(runAgentMock.mock.calls[0]?.[1]).toMatchObject({
        cortexAgyHookScript: hookScript,
      });

      // When the hook disappears on disk later, the next agy launch omits it so the static fallback applies.
      runAgentMock.mockClear();
      await handlerDeps.runAgent(base);
      expect(runAgentMock.mock.calls[0]?.[0]).toMatchObject({ name: 'agy' });
      expect(runAgentMock.mock.calls[0]?.[1]).not.toHaveProperty('cortexAgyHookScript');

      runAgentMock.mockClear();
      await handlerDeps.runAgent({ ...base, backend: 'claude' });
      expect(runAgentMock.mock.calls[0]?.[0]).toMatchObject({ name: 'claude' });
      expect(runAgentMock.mock.calls[0]?.[1]).not.toHaveProperty('cortexAgyHookScript');
      expect(resolveHook).toHaveBeenCalledTimes(3);
    });

    it('wires the host-input resolver into scheduled jobs', async () => {
      await bootstrap(makeDeps());
      await capturedWorkerDeps().scheduledHandler(SCHEDULED_JOB);
      const handlerDeps = handleScheduledJobMock.mock.calls[0]?.[1] as Parameters<
        typeof handleScheduledJob
      >[1];
      if (handlerDeps.resolveHostInputs === undefined) {
        throw new Error('bootstrap wired no resolveHostInputs');
      }

      await expect(
        handlerDeps.resolveHostInputs([], {
          workspacePath: '/workspace',
          now: new Date(),
          skillId: 'morning-briefing' as SkillId,
          timezone: 'Europe/Copenhagen',
        }),
      ).resolves.toEqual({});
    });

    it('runs Claude on the service model unless the run pins its own', async () => {
      const config = { ...piConfig, claudeModel: 'claude-opus-5-5' as ClaudeModel };
      await runScheduledAgent(config, { backend: 'claude' });
      expect(runAgentMock.mock.calls[0]?.[1]).toMatchObject({
        modelSelection: { model: 'claude-opus-5-5' },
      });

      runAgentMock.mockClear();
      handleScheduledJobMock.mockClear();
      await runScheduledAgent(config, { backend: 'claude', modelSelection: { model: 'sonnet' } });
      expect(runAgentMock.mock.calls[0]?.[1]).toMatchObject({
        modelSelection: { model: 'sonnet' },
      });
    });

    /** Bootstrap over `config`, then return the streaming run bootstrap hands to the chat handler. */
    async function chatStreamingRun(
      config: AppConfig,
    ): Promise<Parameters<typeof handleChatJob>[1]['runAgentStreaming']> {
      await bootstrap(makeDepsWithConfig(config));
      await capturedWorkerDeps().chatHandler(CHAT_JOB);
      const handlerDeps = handleChatJobMock.mock.calls[0]?.[1] as Parameters<
        typeof handleChatJob
      >[1];
      return handlerDeps.runAgentStreaming;
    }

    const CHAT_OPTIONS: AgentOptions = {
      cwd: '/workspace',
      prompt: 'hello',
      allowedTools: [],
      timeoutMs: 1_000,
    };

    it('runs chat on the resolved backend, chat Pi model and service containment', async () => {
      const runStreaming = await chatStreamingRun({ ...piConfig, piScheduledModel: 'cheap-model' });
      const onChunk = vi.fn();

      await runStreaming(CHAT_OPTIONS, onChunk);

      expect(runAgentStreamingMock).toHaveBeenCalledOnce();
      const [backend, options, chunkSink] = runAgentStreamingMock.mock.calls[0] ?? [];
      expect(backend).toMatchObject({ name: 'pi' });
      expect(options).toMatchObject({
        prompt: 'hello',
        modelSelection: { provider: 'vllm', model: 'chat-model' },
        containment: { kind: 'none' },
      });
      expect(chunkSink).toBe(onChunk);
    });

    it('never hands the Pi model to a chat run that pins the claude backend', async () => {
      const runStreaming = await chatStreamingRun(piConfig);

      await runStreaming({ ...CHAT_OPTIONS, backend: 'claude' }, vi.fn());

      const [backend, options] = runAgentStreamingMock.mock.calls[0] ?? [];
      expect(backend).toMatchObject({ name: 'claude' });
      expect(options).not.toHaveProperty('modelSelection');
    });

    it('serializes chat runs: the second starts only after the first settles', async () => {
      let finishFirst: (result: AgentResult) => void = () => {};
      runAgentStreamingMock.mockReturnValueOnce(
        new Promise((resolve) => {
          finishFirst = resolve;
        }),
      );
      const runStreaming = await chatStreamingRun(piConfig);

      const first = runStreaming(CHAT_OPTIONS, vi.fn());
      const second = runStreaming(CHAT_OPTIONS, vi.fn());
      await vi.waitFor(() => expect(runAgentStreamingMock).toHaveBeenCalledOnce());
      await new Promise((r) => setTimeout(r, 10));
      expect(runAgentStreamingMock).toHaveBeenCalledOnce();

      finishFirst(AGENT_SUCCESS);
      await Promise.all([first, second]);
      expect(runAgentStreamingMock).toHaveBeenCalledTimes(2);
    });

    it('releases the chat lock when a run rejects, so the next run still starts', async () => {
      runAgentStreamingMock.mockRejectedValueOnce(new Error('agent crashed'));
      const runStreaming = await chatStreamingRun(piConfig);

      const first = runStreaming(CHAT_OPTIONS, vi.fn());
      const second = runStreaming(CHAT_OPTIONS, vi.fn());

      await expect(first).rejects.toThrow('agent crashed');
      await expect(second).resolves.toEqual(AGENT_SUCCESS);
      expect(runAgentStreamingMock).toHaveBeenCalledTimes(2);
    });
  });

  describe('/research command (FR-090, AD-9)', () => {
    it('enqueues research job and sends confirmation on valid /research command', async () => {
      await bootstrap(makeDeps());
      mockTelegram._triggerMessage({
        userId: AUTHORIZED_USER_ID,
        chatId: 99988877,
        text: '/research AI agents and their applications',
      });
      await new Promise((r) => setTimeout(r, 50));

      expect(mockQueues.enqueueResearch).toHaveBeenCalledOnce();
      expect(mockTelegram.sendMessage).toHaveBeenCalledWith(
        99988877,
        expect.stringContaining('Research enqueued'),
      );
      expect(mockQueues.enqueueChat).not.toHaveBeenCalled();
    });

    it('sends error message when /research has no topic (FR-092)', async () => {
      await bootstrap(makeDeps());
      mockTelegram._triggerMessage({
        userId: AUTHORIZED_USER_ID,
        chatId: 99988877,
        text: '/research',
      });
      await new Promise((r) => setTimeout(r, 50));

      expect(mockTelegram.sendMessage).toHaveBeenCalledWith(
        99988877,
        expect.stringContaining('must not be empty'),
      );
      expect(mockQueues.enqueueResearch).not.toHaveBeenCalled();
    });

    it('sends quota error when quota is too low (FR-072)', async () => {
      // Override quota tracker to return false (not enough quota)
      const lowQuotaTracker = {
        hasQuota: vi.fn().mockResolvedValue(false),
        getRemaining: vi.fn().mockResolvedValue(2),
        getUsed: vi.fn().mockResolvedValue(48),
        increment: vi.fn().mockResolvedValue(undefined),
      };
      const deps: BootstrapDeps = {
        ...makeDeps(),
        createQuotaTrackerFn: vi.fn().mockReturnValue({
          tracker: lowQuotaTracker,
          disconnect: vi.fn().mockResolvedValue(undefined),
        }),
      };
      await bootstrap(deps);
      mockTelegram._triggerMessage({
        userId: AUTHORIZED_USER_ID,
        chatId: 99988877,
        text: '/research quantum computing',
      });
      await new Promise((r) => setTimeout(r, 50));

      expect(mockTelegram.sendMessage).toHaveBeenCalledWith(
        99988877,
        expect.stringContaining('quota'),
      );
      expect(mockQueues.enqueueResearch).not.toHaveBeenCalled();
    });

    it('includes topic in confirmation message', async () => {
      await bootstrap(makeDeps());
      mockTelegram._triggerMessage({
        userId: AUTHORIZED_USER_ID,
        chatId: 99988877,
        text: '/research blockchain technology',
      });
      await new Promise((r) => setTimeout(r, 50));

      expect(mockTelegram.sendMessage).toHaveBeenCalledWith(
        99988877,
        expect.stringContaining('blockchain technology'),
      );
    });

    it('does not route /research to chat queue', async () => {
      await bootstrap(makeDeps());
      mockTelegram._triggerMessage({
        userId: AUTHORIZED_USER_ID,
        chatId: 99988877,
        text: '/research machine learning',
      });
      await new Promise((r) => setTimeout(r, 50));

      expect(mockQueues.enqueueChat).not.toHaveBeenCalled();
    });

    it('handles /research with URL source hints', async () => {
      await bootstrap(makeDeps());
      mockTelegram._triggerMessage({
        userId: AUTHORIZED_USER_ID,
        chatId: 99988877,
        text: '/research neural networks https://arxiv.org/paper1',
      });
      await new Promise((r) => setTimeout(r, 50));

      expect(mockQueues.enqueueResearch).toHaveBeenCalledOnce();
      const callArgs = (mockQueues.enqueueResearch as ReturnType<typeof vi.fn>).mock.calls.at(0);
      if (callArgs === undefined) throw new Error('Research job was not enqueued');
      expect(callArgs[0]).toBe('telegram:7001:research');
      const jobData = callArgs[1] as { prompt: string; sourceHints: string[] };
      expect(jobData.prompt).toBe('neural networks');
      expect(jobData.sourceHints).toContain('https://arxiv.org/paper1');
    });
  });
});
