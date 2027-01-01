import { randomBytes, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Redis } from 'ioredis';
import { formatAgentFailure } from './core/agent-failure.js';
import { createAsyncMutex } from './core/async-mutex.js';
import { describeChatFallback, skillsWithInertFallback } from './core/backend-fallback.js';
import type { FugueAccess, ShownReviews } from './core/fugue-review.js';
import type { HostInputResolver, MergeDeskListOutcome } from './core/host-inputs.js';
import {
  type ServiceModelSelections,
  resolveModelSelection,
  scheduledModelSelections,
} from './core/model-selection.js';
import { makeTelegramUserId } from './core/types.js';
import type { Result, ScheduledJob, SkillId, TelegramUserId } from './core/types.js';
import { type WorkstationPowerPort, powerTokenFrom } from './core/workstation-power.js';
import type {
  AgentBackend,
  AgentOptions,
  AgentResult,
  OnStreamChunk,
  runAgent,
  runAgentStreaming,
} from './infra/agent-backends/index.js';
import type { BankLedgerRunner, BankPortsRunner } from './infra/bank-ports.js';
import type { AppConfig } from './infra/config.js';
import type {
  NotebookLMAdapter,
  NotebookLMCredentials,
  createNotebookLMAdapter,
} from './infra/notebooklm-client.js';
import type { Queues } from './infra/queue.js';
import type { QuotaRedisClient, QuotaTracker } from './infra/quota-tracker.js';
import type { RedisClient, SessionStore } from './infra/session-store.js';
import { sharedRedis } from './infra/shared-redis.js';
import type { SkillQualityRecorder } from './infra/skill-quality.js';
import type { SkillWatcher } from './infra/skill-watcher.js';
import type { TelegramAdapter } from './infra/telegram.js';
import type { createTelegramAdapter } from './infra/telegram.js';
import type { createTmux } from './infra/tmux.js';
import type { BankDesk } from './orchestration/bank-desk.js';
import type { handleChatJob } from './orchestration/chat-handler.js';
import type { FoodDesk } from './orchestration/food-desk.js';
import type { FugueReviews } from './orchestration/fugue-reviews.js';
import type { MailSearch } from './orchestration/mail-handler.js';
import type { MergeDesk } from './orchestration/merge-desk.js';
import { routeMessage } from './orchestration/message-router.js';
import type { handlePodcastJob } from './orchestration/podcast-handler.js';
import { type Polling, startPolling } from './orchestration/polling.js';
import type { PowerDesk } from './orchestration/power-desk.js';
import type {
  handleRecurringReminderJob,
  handleReminderJob,
} from './orchestration/reminder-handler.js';
import type { handleResearchJob } from './orchestration/research-handler.js';
import type { handleScheduledJob } from './orchestration/scheduled-handler.js';
import type { CronScheduler } from './orchestration/scheduler.js';
import { type ScriptModules, createScriptModules } from './orchestration/script-modules.js';
import type { importScriptModule } from './orchestration/script-skill.js';
import type { TmuxDesk } from './orchestration/tmux-desk.js';
import { createTurnStops } from './orchestration/turn-stops.js';
import type { Workers, createWorkers } from './orchestration/worker.js';

// ─── Injectable deps (for testability) ───────────────────────────────────────

type RedisConnection = { host: string; port: number };
type AgentRun = (options: AgentOptions) => Promise<AgentResult>;
type StreamingAgentRun = (options: AgentOptions, onChunk: OnStreamChunk) => Promise<AgentResult>;
type SessionStoreHandle = { sessionStore: SessionStore; disconnect: () => Promise<void> };
type QuotaTrackerHandle = { tracker: QuotaTracker; disconnect: () => Promise<void> };

export type BootstrapDeps = {
  readonly loadConfigFn?: () => Result<AppConfig, string>;
  readonly createTelegramAdapterFn?: typeof createTelegramAdapter;
  readonly createQueuesFn?: (conn: RedisConnection) => Queues;
  readonly createSkillWatcherFn?: (dir: string) => SkillWatcher;
  readonly createSchedulerFn?: (
    enq: (job: ScheduledJob) => Promise<void>,
    isJobKnown: (jobId: string) => Promise<boolean>,
    isJobCompleted: (jobId: string) => Promise<boolean>,
  ) => CronScheduler;
  readonly importScriptModuleFn?: typeof importScriptModule;
  readonly createWorkersFn?: typeof createWorkers;
  /** The backend runner every non-streaming agent run reaches after backend and model resolution. */
  readonly runAgentFn?: typeof runAgent;
  /** The backend runner every chat (streaming) run reaches after backend and model resolution. */
  readonly runAgentStreamingFn?: typeof runAgentStreaming;
  /** Resolves the cortex agy hook script path; defaults to the live-checkout lookup. */
  readonly resolveCortexAgyHookScriptFn?: () => string | null;
  readonly createNotebookLMAdapterFn?: typeof createNotebookLMAdapter;
  readonly handleChatJobFn?: typeof handleChatJob;
  readonly handleScheduledJobFn?: typeof handleScheduledJob;
  readonly handleReminderJobFn?: typeof handleReminderJob;
  readonly handleRecurringReminderJobFn?: typeof handleRecurringReminderJob;
  readonly handleResearchJobFn?: typeof handleResearchJob;
  readonly handlePodcastJobFn?: typeof handlePodcastJob;
  readonly createSessionStoreFn?: (redis: RedisConnection) => SessionStoreHandle;
  readonly createQuotaTrackerFn?: (redis: RedisConnection) => QuotaTrackerHandle;
  readonly createShownReviewsFn?: () => ShownReviews;
  readonly createTmuxFn?: typeof createTmux;
  readonly createWorkstationPowerPortFn?: () => WorkstationPowerPort;
  readonly runMergeDeskListFn?: () => Promise<MergeDeskListOutcome>;
  readonly withBankLedgerFn?: BankLedgerRunner;
  readonly withBankPortsFn?: BankPortsRunner;
};

// ─── Wiring types ─────────────────────────────────────────────────────────────

type AdapterFactories = Required<
  Pick<
    BootstrapDeps,
    | 'loadConfigFn'
    | 'createTelegramAdapterFn'
    | 'createQueuesFn'
    | 'createSkillWatcherFn'
    | 'createSchedulerFn'
    | 'importScriptModuleFn'
  >
>;

type JobRuntime = Required<
  Pick<
    BootstrapDeps,
    | 'createWorkersFn'
    | 'handleChatJobFn'
    | 'handleScheduledJobFn'
    | 'handleReminderJobFn'
    | 'handleRecurringReminderJobFn'
    | 'handleResearchJobFn'
    | 'handlePodcastJobFn'
  >
>;

type CortexExtraction = (sessionId: string, cwd: string) => Promise<void>;

type AgentRuntime = {
  /** On-demand runs (research LLM, memory summaries) on the service-wide model defaults. */
  readonly runAgent: AgentRun;
  /** Scheduled skills may run on a cheaper/faster Pi model than chat (RECLAW_PI_SCHEDULED_MODEL). */
  readonly runScheduled: AgentRun;
  /** Serialized: chat runs share conversation state. */
  readonly runChatStreaming: StreamingAgentRun;
  readonly triggerCortexExtraction: CortexExtraction | undefined;
  readonly recordSkillQuality: SkillQualityRecorder;
};

/** The stores bootstrap keeps on Redis, and the one way to release them all. */
type RedisStores = {
  readonly sessionStore: SessionStore;
  readonly quotaTracker: QuotaTracker;
  /** Undefined when no Fugue host is configured. */
  /** The configured Fugue host and what is shown of it. */
  readonly fugue: { readonly access: FugueAccess; readonly shown: ShownReviews } | undefined;
  readonly disconnect: () => Promise<void>;
};

/** AD-5: the NotebookLM adapter is created on the first job that needs it, then reused. */
type LazyNotebookLM = {
  readonly get: () => Promise<NotebookLMAdapter | null>;
  readonly dispose: () => Promise<void>;
};

type CreateNotebookLMAdapter = (credentials: NotebookLMCredentials) => Promise<NotebookLMAdapter>;

type NotebookLMConfig = Pick<
  AppConfig,
  'notebooklmAuthToken' | 'notebooklmCookies' | 'googleEmail' | 'googlePassword'
>;

type Components = {
  /** Undefined when no Gmail OAuth client is configured. */
  readonly searchMail: MailSearch | undefined;
  readonly askFood: FoodDesk;
  /** Undefined when no Fugue host is configured. */
  readonly fugueReviews: FugueReviews | undefined;
  readonly mergeDesk: MergeDesk;
  readonly bankDesk: BankDesk;
  readonly power: PowerDesk;
  readonly tmux: TmuxDesk;
  readonly telegram: TelegramAdapter;
  readonly queues: Queues;
  readonly sessionStore: SessionStore;
  readonly quotaTracker: QuotaTracker;
  /** Releases the session store and the quota tracker, and their shared connection. */
  readonly disconnectRedis: () => Promise<void>;
  readonly skillWatcher: SkillWatcher;
  readonly scripts: ScriptModules;
  readonly scheduler: CronScheduler;
  readonly notebookLM: LazyNotebookLM;
};

type WorkerDeps = Parameters<typeof createWorkers>[0];
type NotebookJobHandlers = Pick<WorkerDeps, 'researchHandler' | 'podcastHandler'>;

type FatalErrorRelay = {
  readonly onFatalError: (err: unknown) => void;
  readonly routeTo: (handler: (err: unknown) => void) => void;
};

// ─── Bootstrap ────────────────────────────────────────────────────────────────

// The composition root is process-scoped. Re-bootstrap (notably in tests) must
// replace, not accumulate, top-level listeners.
let activeProcessListenerCleanup: (() => void) | null = null;

/**
 * Bootstrap the agent: load config, wire all components, start services.
 * Returns a shutdown function. Exported for testability.
 *
 * Infrastructure modules are conditionally loaded lazily — only when the
 * corresponding dep is not injected. This lets tests provide mocks without
 * triggering zod-dependent module initialization.
 *
 * FR-004: Scheduled tasks via cron scheduler.
 * FR-009: Personality file shapes agent behavior.
 * FR-040: Deployable as containerized workload.
 * US2: Morning briefing at 7am.
 * US3: HN AI digest on Fridays.
 * US4: Agent workspace with Cortex memory.
 */
export async function bootstrap(injected: BootstrapDeps = {}): Promise<() => Promise<void>> {
  const factories = await resolveAdapterFactories(injected);
  const jobs = await resolveJobRuntime(injected);
  const config = await loadAppConfig(factories.loadConfigFn);
  const agents = await createAgentRuntime(config, injected);
  const fatal = createFatalErrorRelay();
  const components = await buildComponents(config, injected, factories, fatal.onFatalError);
  const notebookHandlers = await createNotebookJobHandlers(config, components, agents, jobs);
  const { createHostInputResolver } = await import('./infra/host-inputs.js');
  const workers = createJobWorkers(
    config,
    components,
    agents,
    jobs,
    notebookHandlers,
    createHostInputResolver(
      injected.runMergeDeskListFn === undefined
        ? {}
        : { runMergeDeskList: injected.runMergeDeskListFn },
    ),
  );
  routeTelegramMessages(config, components);
  const pollings = await startServices(config, components, workers);
  return superviseProcess(() => stopServices(components, workers, pollings), fatal);
}

// ─── Dependency resolution ───────────────────────────────────────────────────

async function resolveAdapterFactories(
  injected: Partial<AdapterFactories>,
): Promise<AdapterFactories> {
  return {
    loadConfigFn:
      injected.loadConfigFn ?? (await import('./infra/config.js').then((m) => m.loadConfig)),
    createTelegramAdapterFn:
      injected.createTelegramAdapterFn ??
      (await import('./infra/telegram.js').then((m) => m.createTelegramAdapter)),
    createQueuesFn:
      injected.createQueuesFn ?? (await import('./infra/queue.js').then((m) => m.createQueues)),
    createSkillWatcherFn:
      injected.createSkillWatcherFn ??
      (await import('./infra/skill-watcher.js').then((m) => m.createSkillWatcher)),
    createSchedulerFn:
      injected.createSchedulerFn ??
      (await import('./orchestration/scheduler.js').then((m) => m.createScheduler)),
    importScriptModuleFn:
      injected.importScriptModuleFn ??
      (await import('./orchestration/script-skill.js').then((m) => m.importScriptModule)),
  };
}

async function resolveJobRuntime(injected: Partial<JobRuntime>): Promise<JobRuntime> {
  const workerModule = await import('./orchestration/worker.js');
  return {
    createWorkersFn: injected.createWorkersFn ?? workerModule.createWorkers,
    handleChatJobFn:
      injected.handleChatJobFn ??
      (await import('./orchestration/chat-handler.js').then((m) => m.handleChatJob)),
    handleScheduledJobFn:
      injected.handleScheduledJobFn ??
      (await import('./orchestration/scheduled-handler.js').then((m) => m.handleScheduledJob)),
    handleReminderJobFn:
      injected.handleReminderJobFn ??
      (await import('./orchestration/reminder-handler.js').then((m) => m.handleReminderJob)),
    handleRecurringReminderJobFn:
      injected.handleRecurringReminderJobFn ??
      (await import('./orchestration/reminder-handler.js').then(
        (m) => m.handleRecurringReminderJob,
      )),
    handleResearchJobFn:
      injected.handleResearchJobFn ??
      (await import('./orchestration/research-handler.js').then((m) => m.handleResearchJob)),
    handlePodcastJobFn:
      injected.handlePodcastJobFn ??
      (await import('./orchestration/podcast-handler.js').then((m) => m.handlePodcastJob)),
  };
}

/** Load config — exit on failure. */
async function loadAppConfig(loadConfigFn: () => Result<AppConfig, string>): Promise<AppConfig> {
  const configResult = loadConfigFn();
  if (!configResult.ok) {
    console.error(`[main] Config error: ${configResult.error}`);
    process.exit(1);
  }
  const loadedConfig = configResult.value;
  // Fill in scriptsDir (for {{scriptsDir}} in skill templates) from the running
  // module's location when SCRIPTS_DIR isn't set, so skills never hardcode a checkout path.
  const { resolveScriptsDir } = await import('./infra/config.js');
  const config: AppConfig = {
    ...loadedConfig,
    scriptsDir: loadedConfig.scriptsDir ?? resolveScriptsDir(),
  };
  console.info(`[main] Config loaded (scriptsDir: ${config.scriptsDir})`);
  return config;
}

// ─── Agent runs ───────────────────────────────────────────────────────────────

type AgentRunnerConfig = Pick<
  AppConfig,
  | 'agentBackend'
  | 'agentContainment'
  | 'claudeModel'
  | 'piProvider'
  | 'piModel'
  | 'agyModel'
  | 'agySkills'
  | 'piScheduledModel'
  | 'chatFallback'
>;
type InjectedAgentRunners = Pick<
  BootstrapDeps,
  'runAgentFn' | 'runAgentStreamingFn' | 'resolveCortexAgyHookScriptFn'
>;

async function createAgentRuntime(
  config: AgentRunnerConfig,
  injected: InjectedAgentRunners,
): Promise<AgentRuntime> {
  const runners = await createAgentRunners(config, injected);
  const triggerCortexExtraction = await createCortexExtraction();
  const recordSkillQuality = await openSkillQualityLog();
  return { ...runners, triggerCortexExtraction, recordSkillQuality };
}

async function createAgentRunners(
  config: AgentRunnerConfig,
  injected: InjectedAgentRunners,
): Promise<Pick<AgentRuntime, 'runAgent' | 'runScheduled' | 'runChatStreaming'>> {
  const { resolveBackend, runAgent, runAgentStreaming } = await import(
    './infra/agent-backends/index.js'
  );
  const resolveAgyHook = await loadAgyHookResolver(injected.resolveCortexAgyHookScriptFn);
  logAgentStartup(config, resolveAgyHook(), resolveBackend(config).name);

  // Resolve the backend first, then the model for THAT backend — the Pi defaults must never
  // reach a Claude run (a per-skill `backend: claude` would otherwise get `--model <vLLM id>`).
  // Every agent run (chat, scheduled, research) passes through here, so this is also where each
  // run gets the service's containment, the skills agy cannot find itself, and cortex's agy hook.
  // The hook path is resolved per launch so checkout updates/installs take effect without restart
  // and a removed path falls back cleanly to the static memory file.
  const forBackend =
    (defaults: ServiceModelSelections) =>
    (opts: AgentOptions): [AgentBackend, AgentOptions] => {
      const backend = opts.backend ?? config.agentBackend;
      const { modelSelection: requested, ...rest } = opts;
      const modelSelection = resolveModelSelection(backend, requested, defaults);
      const cortexAgyHookScript = backend === 'agy' ? resolveAgyHook() : null;
      const contained = {
        ...rest,
        containment: config.agentContainment,
        skillDirectories: config.agySkills,
        ...(cortexAgyHookScript !== null ? { cortexAgyHookScript } : {}),
      };
      return [
        resolveBackend({ agentBackend: backend }),
        modelSelection ? { ...contained, modelSelection } : contained,
      ];
    };

  const serviceSelections = serviceModelSelections(config);
  const scheduledSelections = scheduledModelSelections(serviceSelections, config.piScheduledModel);
  const run = injected.runAgentFn ?? runAgent;
  const runStreaming = injected.runAgentStreamingFn ?? runAgentStreaming;
  return {
    runAgent: (opts) => run(...forBackend(serviceSelections)(opts)),
    runScheduled: (opts) => run(...forBackend(scheduledSelections)(opts)),
    runChatStreaming: serialized((opts, onChunk) =>
      runStreaming(...forBackend(serviceSelections)(opts), onChunk),
    ),
  };
}

function logAgentStartup(
  config: AgentRunnerConfig,
  initialAgyHook: string | null,
  backendName: string,
): void {
  console.info(`[main] Agent backend: ${backendName}`);
  if (config.agentBackend === 'agy') {
    if (initialAgyHook !== null) {
      console.info(`[main] Cortex agy PreInvocation hook enabled: ${initialAgyHook}`);
    } else {
      console.warn(
        '[main] Cortex agy PreInvocation hook not found — agy runs will fall back to static .claude/cortex-memory.local.md',
      );
    }
  }
  console.info(describeContainment(config.agentContainment));
  console.info(
    describeChatFallback(config.agentBackend, config.chatFallback, {
      piProvider: config.piProvider,
    }),
  );
}

async function loadAgyHookResolver(
  injectedFn: BootstrapDeps['resolveCortexAgyHookScriptFn'],
): Promise<() => string | null> {
  if (injectedFn !== undefined) return injectedFn;
  const { resolveCortexAgyHookScript } = await import('./infra/cortex-extract.js');
  return resolveCortexAgyHookScript;
}

/**
 * The service-wide defaults per backend: RECLAW_CLAUDE_MODEL, RECLAW_AGY_MODEL, and
 * RECLAW_PI_PROVIDER / RECLAW_PI_MODEL. A backend with nothing set is absent and uses its CLI's own default.
 */
function serviceModelSelections(
  config: Pick<AppConfig, 'claudeModel' | 'piProvider' | 'piModel' | 'agyModel'>,
): ServiceModelSelections {
  const { claudeModel, piProvider, piModel, agyModel } = config;
  return {
    ...(claudeModel !== undefined ? { claude: { model: claudeModel } } : {}),
    ...(agyModel !== undefined ? { agy: { model: agyModel } } : {}),
    ...(piProvider !== undefined || piModel !== undefined
      ? {
          pi: {
            ...(piProvider !== undefined ? { provider: piProvider } : {}),
            ...(piModel !== undefined ? { model: piModel } : {}),
          },
        }
      : {}),
  };
}

function describeContainment(containment: AgentRunnerConfig['agentContainment']): string {
  return containment.kind === 'systemd-scope'
    ? `[main] Agent containment: systemd scope per run in ${containment.slice} (bindsTo=${containment.bindsTo ?? 'none'}, runtimeMaxSec=${containment.runtimeMaxSec})`
    : '[main] Agent containment: none — a timed-out run only signals the agent process';
}

/**
 * One call at a time, in order. Chat runs need it because they share conversation state;
 * scheduled jobs run independently on disjoint activity/session lineages.
 */
function serialized<Args extends readonly unknown[], T>(
  run: (...args: Args) => Promise<T>,
): (...args: Args) => Promise<T> {
  const mutex = createAsyncMutex();
  return async (...args) => {
    const release = await mutex.acquire();
    try {
      return await run(...args);
    } finally {
      release();
    }
  };
}

/** Cortex extraction is always on when its script is installed; no config needed. */
async function createCortexExtraction(): Promise<CortexExtraction | undefined> {
  const { resolveCortexExtractScript, createCortexExtractor } = await import(
    './infra/cortex-extract.js'
  );
  const scriptPath = resolveCortexExtractScript();
  if (!scriptPath) {
    console.warn('[main] Cortex extraction disabled: script not found');
    return undefined;
  }
  console.info(`[main] Cortex extraction enabled: ${scriptPath}`);
  return createCortexExtractor(scriptPath);
}

async function openSkillQualityLog(): Promise<SkillQualityRecorder> {
  const { createSkillQualityRecorder } = await import('./infra/skill-quality.js');
  const logPath = join(homedir(), '.cache', 'reclaw', 'skill-quality.jsonl');
  const recorder = createSkillQualityRecorder(logPath);
  console.info(`[main] Skill quality recorder enabled: ${logPath}`);
  return recorder;
}

// ─── Components ───────────────────────────────────────────────────────────────

type ComponentConfig = NotebookLMConfig &
  MailConfig &
  Pick<
    AppConfig,
    | 'fugue'
    | 'telegramToken'
    | 'authorizedUserIds'
    | 'redisHost'
    | 'redisPort'
    | 'skillsDir'
    | 'agentBackend'
    | 'piProvider'
  >;
type InjectedComponents = Pick<
  BootstrapDeps,
  | 'createSessionStoreFn'
  | 'createQuotaTrackerFn'
  | 'createShownReviewsFn'
  | 'createNotebookLMAdapterFn'
  | 'createTmuxFn'
  | 'createWorkstationPowerPortFn'
  | 'runMergeDeskListFn'
  | 'withBankLedgerFn'
  | 'withBankPortsFn'
>;

async function buildComponents(
  config: ComponentConfig,
  injected: InjectedComponents,
  factories: Omit<AdapterFactories, 'loadConfigFn'>,
  onFatalError: (err: unknown) => void,
): Promise<Components> {
  const connection: RedisConnection = { host: config.redisHost, port: config.redisPort };
  const authorizedUserIds = parseAuthorizedUserIds(config.authorizedUserIds);
  const telegram = factories.createTelegramAdapterFn({
    token: config.telegramToken,
    authorizedUserIds,
    onFatalError,
  });
  const queues = factories.createQueuesFn(connection);
  const redisStores = await openRedisStores(injected, connection, config);
  console.info('[main] Session store created');
  const skillWatcher = factories.createSkillWatcherFn(config.skillsDir);
  const scheduler = factories.createSchedulerFn(
    queues.enqueueScheduled,
    queues.isScheduledJobKnown,
    queues.isScheduledJobCompleted,
  );
  const scripts = createScriptModules(config.skillsDir, factories.importScriptModuleFn);
  reconcileOnRegistryChange(
    skillWatcher,
    scripts,
    scheduler,
    config.agentBackend,
    config.piProvider,
  );
  const { tmux, mergeDesk, bankDesk, power, fugueReviews } = await buildDesks(
    telegram,
    config,
    authorizedUserIds,
    redisStores.fugue,
    injected,
  );
  return {
    telegram,
    queues,
    sessionStore: redisStores.sessionStore,
    quotaTracker: redisStores.quotaTracker,
    disconnectRedis: redisStores.disconnect,
    skillWatcher,
    scripts,
    scheduler,
    notebookLM: lazyNotebookLM(config, injected.createNotebookLMAdapterFn ?? loadNotebookLMAdapter),
    searchMail: await mailSearch(config),
    askFood: await foodRequests(),
    fugueReviews,
    mergeDesk,
    bankDesk,
    power,
    tmux,
  };
}

/** Builds the interactive Telegram desks and wires button and reply handlers onto `telegram`. */
async function buildDesks(
  telegram: TelegramAdapter,
  config: Pick<AppConfig, 'authorizedUserIds' | 'timezone'>,
  authorizedUserIds: readonly TelegramUserId[],
  fugue: RedisStores['fugue'],
  injected: Pick<
    InjectedComponents,
    | 'createTmuxFn'
    | 'createWorkstationPowerPortFn'
    | 'runMergeDeskListFn'
    | 'withBankLedgerFn'
    | 'withBankPortsFn'
  >,
): Promise<Pick<Components, 'tmux' | 'mergeDesk' | 'bankDesk' | 'power' | 'fugueReviews'>> {
  const tmux = await tmuxDeskFor(telegram, config, injected.createTmuxFn);
  const mergeDesk = await mergeDeskFor(telegram, authorizedUserIds, injected.runMergeDeskListFn);
  const bankDesk = await bankDeskFor(telegram, authorizedUserIds, injected);
  const power = await powerDeskFor(telegram, config, injected.createWorkstationPowerPortFn);
  const fugueReviews = await fugueReviewsIn(telegram, fugue, config);
  // tmux first: it needs no Redis to know which messages are its own.
  const desks = [tmux, ...(fugueReviews ? [fugueReviews] : [])];
  telegram.onButtonPressed(
    firstAnswer([tmux.press, power.press, ...(fugueReviews ? [fugueReviews.press] : [])]),
  );
  telegram.onReply(firstAnswer(desks.map(({ reply }) => reply)));
  return { tmux, mergeDesk, bankDesk, power, fugueReviews };
}

/** Asks each handler in turn, until one knows what it is asked about. */
function firstAnswer<Args extends readonly unknown[], Answer>(
  handlers: readonly ((...args: Args) => Promise<Answer | undefined>)[],
): (...args: Args) => Promise<Answer | undefined> {
  return async (...args) => {
    for (const handler of handlers) {
      const answer = await handler(...args);
      if (answer !== undefined) return answer;
    }
    return undefined;
  };
}

/** The tmux of the user that reclaw runs as, for every authorized user in their private chat. */
async function tmuxDeskFor(
  telegram: TelegramAdapter,
  config: Pick<AppConfig, 'authorizedUserIds'>,
  createTmuxFn: BootstrapDeps['createTmuxFn'],
): Promise<TmuxDesk> {
  const [tmux, { createTmuxDesk }, { setTimeout: pause }] = await Promise.all([
    import('./infra/tmux.js'),
    import('./orchestration/tmux-desk.js'),
    import('node:timers/promises'),
  ]);
  return createTmuxDesk({
    tmux: (createTmuxFn ?? tmux.createTmux)(() => tmux.defaultTmuxSocket(process.env)),
    telegram,
    chatIds: config.authorizedUserIds,
    pause: (ms) => pause(ms),
    now: Date.now,
  });
}

/** Open pull requests in Merge Desk, listed on demand in authorized users' private chats. */
async function mergeDeskFor(
  telegram: TelegramAdapter,
  authorizedUserIds: readonly TelegramUserId[],
  runMergeDeskListFn: BootstrapDeps['runMergeDeskListFn'],
): Promise<MergeDesk> {
  const [{ runMergeDeskList }, { createMergeDesk }] = await Promise.all([
    import('./infra/host-inputs.js'),
    import('./orchestration/merge-desk.js'),
  ]);
  return createMergeDesk({
    runList: runMergeDeskListFn ?? runMergeDeskList,
    telegram,
    chatIds: authorizedUserIds,
  });
}

/** Bank status, on-demand sync, and MitID linking on the host in authorized private chats. */
async function bankDeskFor(
  telegram: TelegramAdapter,
  authorizedUserIds: readonly TelegramUserId[],
  injected: Pick<BootstrapDeps, 'withBankLedgerFn' | 'withBankPortsFn'>,
): Promise<BankDesk> {
  const [{ withBankLedger, withBankPorts }, { createBankDesk }] = await Promise.all([
    import('./infra/bank-ports.js'),
    import('./orchestration/bank-desk.js'),
  ]);
  return createBankDesk({
    withLedger: injected.withBankLedgerFn ?? withBankLedger,
    withPorts: injected.withBankPortsFn ?? withBankPorts,
    telegram,
    chatIds: authorizedUserIds,
    newState: randomUUID,
    now: () => new Date(),
  });
}

/** The workstation's plug, controlled from the authorized users' private chats. */
async function powerDeskFor(
  telegram: TelegramAdapter,
  config: Pick<AppConfig, 'authorizedUserIds'>,
  createWorkstationPowerPortFn: BootstrapDeps['createWorkstationPowerPortFn'],
): Promise<PowerDesk> {
  const [{ createWorkstationPowerPort }, { createPowerDesk }, { setTimeout: pause }] =
    await Promise.all([
      import('./infra/workstation-power.js'),
      import('./orchestration/power-desk.js'),
      import('node:timers/promises'),
    ]);
  return createPowerDesk({
    power: (createWorkstationPowerPortFn ?? createWorkstationPowerPort)(),
    telegram,
    chatIds: config.authorizedUserIds,
    newToken: () => powerTokenFrom(randomBytes(12).toString('base64url')),
    sleep: (ms) => pause(ms),
    now: Date.now,
  });
}

/** The reviews of the configured Fugue host, shown to every authorized user in their private chat. */
async function fugueReviewsIn(
  telegram: TelegramAdapter,
  fugue: RedisStores['fugue'],
  config: Pick<AppConfig, 'authorizedUserIds' | 'timezone'>,
): Promise<FugueReviews | undefined> {
  if (fugue === undefined) {
    console.info('[main] Fugue reviews: off (FUGUE_URL and FUGUE_TOKEN not set)');
    return undefined;
  }
  const [{ createFugueClient }, { createFugueReviews }, { reviewTokenFrom }] = await Promise.all([
    import('./infra/fugue-client.js'),
    import('./orchestration/fugue-reviews.js'),
    import('./core/fugue-review.js'),
  ]);
  const reviews = createFugueReviews({
    fugue: createFugueClient(fugue.access),
    shown: fugue.shown,
    telegram,
    chatIds: config.authorizedUserIds,
    newToken: () => reviewTokenFrom(randomBytes(12).toString('base64url')),
    timeZone: config.timezone,
  });
  console.info(`[main] Fugue reviews: on (${fugue.access.url})`);
  return reviews;
}

type MailConfig = Pick<AppConfig, 'gmailClient' | 'agentContainment' | 'timezone'>;

/** /mail, or undefined without a Gmail OAuth client. Searches run one at a time. */
async function mailSearch(config: MailConfig): Promise<MailSearch | undefined> {
  const { gmailClient } = config;
  if (gmailClient === undefined) {
    console.info('[main] Mail search: off (GMAIL_CLIENT_ID and GMAIL_CLIENT_SECRET not set)');
    return undefined;
  }
  const [{ createGmailClient }, loginStore, { createIsolatedModel }, { createMailSearch }] =
    await Promise.all([
      import('./infra/gmail-client.js'),
      import('./infra/gmail-login-store.js'),
      import('./infra/isolated-model.js'),
      import('./orchestration/mail-handler.js'),
    ]);
  console.info('[main] Mail search: on');
  return serialized(
    createMailSearch({
      mailbox: createGmailClient({
        client: gmailClient,
        readLogin: () => loginStore.readGmailLogin(loginStore.GMAIL_LOGIN_PATH),
      }),
      model: createIsolatedModel({ containment: config.agentContainment }),
      timeZone: config.timezone,
      now: () => new Date(),
    }),
  );
}

/** /food, and choices from the food plan. One at a time: they share one login and one basket. */
async function foodRequests(): Promise<FoodDesk> {
  const [{ withFoodPorts }, { foodDesk }] = await Promise.all([
    import('./infra/food-ports.js'),
    import('./orchestration/food-desk.js'),
  ]);
  return serialized(foodDesk(withFoodPorts));
}

/** Exits on the first invalid id: Telegram must never run with a partial allow-list. */
function parseAuthorizedUserIds(rawIds: readonly number[]): TelegramUserId[] {
  return rawIds.map((rawId) => {
    const parsed = makeTelegramUserId(rawId);
    if (!parsed.ok) {
      console.error(`[main] Invalid authorizedUserIds entry: ${parsed.error}`);
      process.exit(1);
    }
    return parsed.value;
  });
}

/**
 * Production shares one ioredis connection between the session store, the quota
 * tracker and the shown Fugue reviews. Its SharedRedis handle opens it only for a store whose factory is not
 * injected, and closes it once at shutdown. An injected store brings its own disconnect.
 */
async function openRedisStores(
  injected: Omit<InjectedComponents, 'createNotebookLMAdapterFn'>,
  connection: RedisConnection,
  { agentBackend, fugue: access }: Pick<AppConfig, 'agentBackend' | 'fugue'>,
): Promise<RedisStores> {
  const redis = sharedRedis(() => connectRedis(connection));
  const injectedSession = injected.createSessionStoreFn?.(connection);
  const injectedQuota = injected.createQuotaTrackerFn?.(connection);
  return {
    sessionStore:
      injectedSession?.sessionStore ?? (await sessionStoreOn(await redis.client(), agentBackend)),
    quotaTracker: injectedQuota?.tracker ?? (await quotaTrackerOn(await redis.client())),
    fugue: access && {
      access,
      shown: injected.createShownReviewsFn?.() ?? (await shownReviewsOn(await redis.client())),
    },
    disconnect: async () => {
      await Promise.all([
        injectedSession?.disconnect(),
        injectedQuota?.disconnect(),
        redis.close(),
      ]);
    },
  };
}

async function connectRedis(connection: RedisConnection): Promise<Redis> {
  const { default: RedisClientCtor } = await import('ioredis');
  return new RedisClientCtor({ ...connection, maxRetriesPerRequest: null });
}

async function sessionStoreOn(
  redis: Redis,
  backend: AppConfig['agentBackend'],
): Promise<SessionStore> {
  const { createSessionStore } = await import('./infra/session-store.js');
  const client: RedisClient = {
    get: (key) => redis.get(key),
    set: (key, value, options) =>
      options?.PX ? redis.set(key, value, 'PX', options.PX) : redis.set(key, value),
    del: (key) => redis.del(key),
    eval: (script, numberOfKeys, ...args) => redis.eval(script, numberOfKeys, ...args),
  };
  return createSessionStore(client, backend);
}

async function shownReviewsOn(redis: Redis): Promise<ShownReviews> {
  const { createShownReviews } = await import('./infra/shown-reviews.js');
  return createShownReviews(redis);
}

async function quotaTrackerOn(redis: Redis): Promise<QuotaTracker> {
  const { createQuotaTracker } = await import('./infra/quota-tracker.js');
  const client: QuotaRedisClient = {
    get: (key) => redis.get(key),
    set: (key, value, mode, ttlSeconds) => redis.set(key, value, mode, ttlSeconds),
    incrby: (key, count) => redis.incrby(key, count),
    expire: (key, ttlSeconds) => redis.expire(key, ttlSeconds),
  };
  return createQuotaTracker(client);
}

/**
 * On every (re)load, reconcile the cron schedule with the skills that can run, and name
 * those that wait for a restart and those an outage of their backend or Pi provider would
 * stop even though they declare a fallback. Only skills not named since the last change are
 * logged.
 */
function reconcileOnRegistryChange(
  skillWatcher: SkillWatcher,
  scripts: ScriptModules,
  scheduler: CronScheduler,
  serviceBackend: AppConfig['agentBackend'],
  piProvider: AppConfig['piProvider'],
): void {
  const warnOfWaiting = warnOfNew('Skills that wait for a restart of reclaw');
  const warnOfInert = warnOfNew('Skills with no fallback on another backend or provider');
  skillWatcher.onRegistryChange((registry) => {
    const { runnable, waiting } = scripts.admit(registry);
    warnOfWaiting(waiting);
    try {
      scheduler.reconcile(runnable);
    } catch (err: unknown) {
      console.error('[main] Failed to reconcile scheduler:', err);
    }
    warnOfInert(skillsWithInertFallback(registry.values(), serviceBackend, { piProvider }));
  });
}

/** Logs the skills that were not in the list before. One that leaves it and returns is named again. */
function warnOfNew(what: string): (ids: readonly SkillId[]) => void {
  let known: readonly SkillId[] = [];
  return (ids) => {
    const added = ids.filter((id) => !known.includes(id));
    known = ids;
    if (added.length > 0) console.warn(`[main] ${what}: ${added.join(', ')}`);
  };
}

const NOTEBOOKLM_AUTH_LOG: Readonly<Record<NotebookLMCredentials['kind'], string>> = {
  token: '[main] Initializing NotebookLM adapter with token auth...',
  google: '[main] Initializing NotebookLM adapter with Google auto-login...',
};

const loadNotebookLMAdapter: CreateNotebookLMAdapter = (credentials) =>
  import('./infra/notebooklm-client.js').then((m) => m.createNotebookLMAdapter(credentials));

/** Token auth wins over Google auto-login; null when neither pair is complete. */
function notebookLMCredentials(config: NotebookLMConfig): NotebookLMCredentials | null {
  const { notebooklmAuthToken: authToken, notebooklmCookies: cookies } = config;
  const { googleEmail: email, googlePassword: password } = config;
  if (authToken && cookies) return { kind: 'token', authToken, cookies };
  if (email && password) return { kind: 'google', email, password };
  return null;
}

/**
 * Concurrent first calls share one in-flight creation, so exactly one adapter exists
 * and `dispose` reaches it. A failed creation is forgotten: the next job tries again.
 */
function lazyNotebookLM(config: NotebookLMConfig, create: CreateNotebookLMAdapter): LazyNotebookLM {
  let creation: Promise<NotebookLMAdapter> | null = null;
  const connect = async (credentials: NotebookLMCredentials): Promise<NotebookLMAdapter> => {
    console.info(NOTEBOOKLM_AUTH_LOG[credentials.kind]);
    const adapter = await create(credentials);
    console.info('[main] NotebookLM adapter initialized successfully');
    return adapter;
  };
  return {
    get: async () => {
      const credentials = notebookLMCredentials(config);
      if (credentials === null) {
        console.warn('[main] NotebookLM credentials not configured — research jobs will fail');
        return null;
      }
      creation ??= connect(credentials).catch((err: unknown) => {
        creation = null;
        throw err;
      });
      return creation;
    },
    dispose: async () => {
      // unread-failure: a failed creation already rejected the job that awaited it, and left nothing to dispose
      const adapter = await creation?.catch(() => null);
      await adapter?.dispose();
    },
  };
}

async function requireNotebookLM(notebookLM: LazyNotebookLM): Promise<NotebookLMAdapter> {
  const adapter = await notebookLM.get();
  if (!adapter) {
    throw new Error(
      'NotebookLM adapter not configured: set NOTEBOOKLM_AUTH_TOKEN + NOTEBOOKLM_COOKIES, or GOOGLE_EMAIL + GOOGLE_PASSWORD',
    );
  }
  return adapter;
}

// ─── Workers ──────────────────────────────────────────────────────────────────

function createJobWorkers(
  config: AppConfig,
  components: Pick<
    Components,
    'telegram' | 'sessionStore' | 'queues' | 'skillWatcher' | 'scripts' | 'scheduler'
  >,
  agents: Pick<
    AgentRuntime,
    'runChatStreaming' | 'runScheduled' | 'recordSkillQuality' | 'triggerCortexExtraction'
  >,
  jobs: Omit<JobRuntime, 'handleResearchJobFn' | 'handlePodcastJobFn'>,
  notebookHandlers: NotebookJobHandlers,
  resolveHostInputs: HostInputResolver,
): Workers {
  const { telegram, sessionStore, queues, skillWatcher, scripts, scheduler } = components;
  const { triggerCortexExtraction } = agents;
  // The stop button on a chat turn's status message ends that turn (bot and worker share this process).
  const turnStops = createTurnStops();
  telegram.onStopPressed(turnStops.stop);
  return jobs.createWorkersFn({
    redisConnection: { host: config.redisHost, port: config.redisPort },
    chatHandler: (job) =>
      jobs.handleChatJobFn(job, {
        runAgentStreaming: agents.runChatStreaming,
        telegram,
        config,
        sessionStore,
        turnStops,
      }),
    scheduledHandler: (job) =>
      jobs.handleScheduledJobFn(job, {
        runAgent: agents.runScheduled,
        telegram,
        skillRegistry: skillWatcher.getRegistry(),
        config,
        processEnvironment: process.env,
        sessionStore,
        recordSkillQuality: agents.recordSkillQuality,
        importScriptModule: scripts.importModule,
        resolveHostInputs,
        completionMode: 'durable',
      }),
    reminderHandler: (job) => jobs.handleReminderJobFn(job, { telegram }),
    recurringReminderHandler: (job) => jobs.handleRecurringReminderJobFn(job, { telegram }),
    ...notebookHandlers,
    telegram,
    sessionStore,
    activityResults: queues.activityResults,
    deliveryOutbox: queues.deliveryOutbox,
    ...(triggerCortexExtraction ? { triggerCortexExtraction } : {}),
    config,
    onScheduledJobCompleted: (job) => scheduler.resolveDependents(job.skillId, job.triggeredAt),
    markScheduledJobCompleted: (jobId) => queues.markScheduledJobCompleted(jobId),
    now: () => new Date(),
  });
}

type ResearchMemoryAgents = Pick<AgentRuntime, 'runAgent' | 'triggerCortexExtraction'>;

/** Research and podcast jobs both need NotebookLM; each job fails when it is not configured. */
async function createNotebookJobHandlers(
  config: Pick<AppConfig, 'workspacePath' | 'obsidianVaultPath'>,
  components: Pick<Components, 'telegram' | 'notebookLM' | 'quotaTracker'>,
  agents: ResearchMemoryAgents,
  jobs: Pick<JobRuntime, 'handleResearchJobFn' | 'handlePodcastJobFn'>,
): Promise<NotebookJobHandlers> {
  const vaultWriter = await import('./infra/vault-writer.js').then((m) => m.createVaultWriter());
  const researchLLM = await import('./infra/research-llm-client.js').then((m) =>
    m.createResearchLLMAdapter(config.workspacePath, 30_000, 600_000, agents.runAgent),
  );
  const { telegram, notebookLM, quotaTracker } = components;
  const vaultBasePath = config.obsidianVaultPath ?? config.workspacePath;
  return {
    researchHandler: async (job) =>
      jobs.handleResearchJobFn(job, {
        notebookLM: await requireNotebookLM(notebookLM),
        researchLLM,
        vaultWriter,
        telegram,
        quotaTracker,
        vaultBasePath,
        cortexRemember: rememberResearchSummary(config.workspacePath, agents),
      }),
    podcastHandler: async (job) =>
      jobs.handlePodcastJobFn(job, {
        notebookLM: await requireNotebookLM(notebookLM),
        telegram,
        vaultBasePath,
      }),
  };
}

function rememberResearchSummary(
  workspacePath: string,
  agents: ResearchMemoryAgents,
): (text: string) => Promise<void> {
  return async (text) => {
    const result = await agents.runAgent({
      cwd: workspacePath,
      prompt: `Store this research summary in memory for future recall:\n\n${text}`,
      allowedTools: [],
      timeoutMs: 30_000,
      sessionKind: 'scheduled',
    });
    if (!result.ok) {
      console.warn(
        `[main] Research memory-summary agent failed: ${formatAgentFailure(result.failure)}`,
      );
    } else if (result.sessionId && agents.triggerCortexExtraction) {
      await agents.triggerCortexExtraction(result.sessionId, workspacePath);
    }
  };
}

// ─── Ingress and startup ──────────────────────────────────────────────────────

/**
 * The returned promise is the durable ingress boundary. A rejection stops
 * polling without acknowledging the update, so Telegram can redeliver it.
 */
function routeTelegramMessages(
  config: Pick<AppConfig, 'agentBackend' | 'obsidianVaultPath' | 'workspacePath'>,
  components: Pick<
    Components,
    | 'telegram'
    | 'sessionStore'
    | 'queues'
    | 'quotaTracker'
    | 'skillWatcher'
    | 'notebookLM'
    | 'searchMail'
    | 'askFood'
    | 'mergeDesk'
    | 'bankDesk'
    | 'power'
    | 'tmux'
  >,
): void {
  const { telegram, sessionStore, queues, quotaTracker, skillWatcher, notebookLM } = components;
  const { searchMail, askFood, mergeDesk, bankDesk, power, tmux } = components;
  telegram.onMessage((msg) =>
    routeMessage(msg, {
      telegram,
      sessionStore,
      queues,
      quotaTracker,
      agentBackend: config.agentBackend,
      getSkillRegistry: skillWatcher.getRegistry,
      getNotebookLM: notebookLM.get,
      vaultBasePath: config.obsidianVaultPath ?? config.workspacePath,
      ...(searchMail !== undefined ? { searchMail } : {}),
      askFood,
      showTmux: tmux.overview,
      handlePower: power.handle,
      handlePrs: mergeDesk.handle,
      handleBank: bankDesk.handle,
    }),
  );
}

/** How often Fugue is asked for its open reviews, counted from the end of the last round. */
const FUGUE_POLL_MS = 5_000;
/** How often the agents in tmux are looked at, counted the same way. */
const TMUX_POLL_MS = 10_000;

/** Returns what is done over and over until reclaw stops. */
async function startServices(
  config: Pick<AppConfig, 'authorizedUserIds' | 'tmuxNotices'>,
  components: Pick<Components, 'skillWatcher' | 'telegram' | 'fugueReviews' | 'tmux'>,
  workers: Workers,
): Promise<readonly Polling[]> {
  const { skillWatcher, telegram, fugueReviews, tmux } = components;
  await loadSkillRegistry(skillWatcher);

  // Accepted chat jobs are durable work and survive process restarts. Never
  // drain them during startup; stable Telegram update IDs deduplicate replay.

  // Workers were constructed with autorun:false. Do not open Telegram ingress
  // until every BullMQ connection is ready and every run loop has been started.
  await workers.start();
  console.info('[main] Workers ready');

  await telegram.start();
  announceRestart(telegram, config.authorizedUserIds);
  console.info('[main] Agent started');
  console.info(`[main] tmux notices: ${config.tmuxNotices}`);
  return [
    ...(fugueReviews ? [startPolling('fugue-reviews', fugueReviews.round, FUGUE_POLL_MS)] : []),
    ...(config.tmuxNotices === 'on' ? [startPolling('tmux', tmux.round, TMUX_POLL_MS)] : []),
  ];
}

/**
 * Must complete before workers start so the skill registry is populated
 * when catch-up jobs are processed (prevents "skill not found" race).
 */
async function loadSkillRegistry(skillWatcher: SkillWatcher): Promise<void> {
  skillWatcher.start();
  await Promise.race([
    skillWatcher.ready(),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('Skill watcher ready timeout (10s)')), 10_000),
    ),
  ]);
}

function announceRestart(telegram: TelegramAdapter, userIds: readonly number[]): void {
  for (const userId of userIds) {
    telegram.sendMessage(userId, 'Reclaw restarted and ready.').catch((err: unknown) => {
      console.error('[main] Failed to send startup notification:', err);
    });
  }
}

// ─── Graceful shutdown ────────────────────────────────────────────────────────

/**
 * Close ingress and producers first, then drain active workers, then close
 * queue connections. This prevents new work from arriving behind a worker
 * that has already begun shutdown.
 */
async function stopServices(
  components: Pick<
    Components,
    'scheduler' | 'skillWatcher' | 'telegram' | 'queues' | 'disconnectRedis' | 'notebookLM'
  >,
  workers: Workers,
  pollings: readonly Polling[],
): Promise<void> {
  const { scheduler, skillWatcher, telegram, queues } = components;
  await Promise.all([
    Promise.resolve(scheduler.stop()),
    skillWatcher.stop(),
    telegram.stop(),
    ...pollings.map((polling) => polling.stop()),
  ]);
  await workers.stop();
  await Promise.all([
    queues.chat.close(),
    queues.scheduled.close(),
    queues.reminder.close(),
    queues.research.close(),
    queues.podcast.close(),
    queues.delivery.close(),
  ]);
  await Promise.all([components.disconnectRedis(), components.notebookLM.dispose()]);
}

/**
 * Forward reference: a fatal Telegram polling failure routes through the same
 * graceful-shutdown path as SIGTERM once `routeTo` wires it. Until then (polling
 * died before bootstrap finished) it exits.
 */
function createFatalErrorRelay(): FatalErrorRelay {
  let handle = (err: unknown): void => {
    console.error('[main] Telegram polling failed before shutdown was wired — exiting:', err);
    process.exit(1);
  };
  return {
    onFatalError: (err) => handle(err),
    routeTo: (handler) => {
      handle = handler;
    },
  };
}

/** Wires signals and fatal errors to one shared shutdown, and returns it. */
function superviseProcess(stop: () => Promise<void>, fatal: FatalErrorRelay): () => Promise<void> {
  const shutdown = once(async () => {
    releaseProcessListeners(removeProcessListeners);
    console.info('[main] Shutting down...');
    await stop();
    console.info('[main] Shutdown complete');
  });
  const handleSignal = exitAfterShutdown(shutdown, 0);
  // A fatal Telegram polling failure drains queues and closes Redis like any other shutdown,
  // but exits 1: the unit has Restart=on-failure, and that restart is the recovery (ADR 0007).
  const handleFatalError = exitAfterShutdown(shutdown, 1);
  fatal.routeTo((err) => {
    console.error('[main] Telegram polling failed fatally — initiating graceful shutdown:', err);
    handleFatalError();
  });
  const removeProcessListeners = installProcessListeners(handleSignal);
  return shutdown;
}

/** Concurrent and repeated calls share the first call's completion promise. */
function once(run: () => Promise<void>): () => Promise<void> {
  let started: Promise<void> | null = null;
  return () => {
    started ??= run();
    return started;
  };
}

/** Shuts down, then exits with `exitCode`, or with 1 when the shutdown fails or hangs. */
function exitAfterShutdown(shutdown: () => Promise<void>, exitCode: 0 | 1): () => void {
  return () => {
    // Force-exit after 15s if graceful shutdown hangs (e.g. BullMQ/Redis handles keeping event loop alive)
    const forceExitTimer = setTimeout(() => {
      console.error('[main] Force-exiting after shutdown timeout');
      process.exit(1);
    }, 15_000);
    forceExitTimer.unref();

    shutdown()
      .then(() => process.exit(exitCode))
      .catch((err: unknown) => {
        console.error('[main] Shutdown error:', err);
        process.exit(1);
      });
  };
}

// Top-level error handlers — without these, an unhandled rejection from any
// of the dozens of `.catch` chains (or a top-level await throw) tears the
// process down with whatever Node prints by default. systemd then crash-loops
// until StartLimitBurst (5 in 5min) trips. Log these explicitly so the cause
// survives in journalctl.
function exitOnUncaughtException(err: unknown): void {
  console.error('[main] uncaughtException — exiting:', err);
  process.exit(1);
}

function logUnhandledRejection(reason: unknown): void {
  console.error('[main] unhandledRejection:', reason);
  // Don't exit — this is recoverable; SIGTERM-driven shutdown still works.
}

/** Replaces the previous bootstrap's listeners and returns the remover for these. */
function installProcessListeners(handleSignal: () => void): () => void {
  const removeProcessListeners = (): void => {
    process.off('SIGTERM', handleSignal);
    process.off('SIGINT', handleSignal);
    process.off('uncaughtException', exitOnUncaughtException);
    process.off('unhandledRejection', logUnhandledRejection);
  };
  activeProcessListenerCleanup?.();
  process.once('SIGTERM', handleSignal);
  process.once('SIGINT', handleSignal);
  process.on('uncaughtException', exitOnUncaughtException);
  process.on('unhandledRejection', logUnhandledRejection);
  activeProcessListenerCleanup = removeProcessListeners;
  return removeProcessListeners;
}

/** Removes the listeners only while they are still the active ones. */
function releaseProcessListeners(removeProcessListeners: () => void): void {
  if (activeProcessListenerCleanup !== removeProcessListeners) return;
  removeProcessListeners();
  activeProcessListenerCleanup = null;
}

// ─── Entry Point ──────────────────────────────────────────────────────────────

const isMain =
  typeof Bun !== 'undefined'
    ? Bun.main === import.meta.filename
    : process.argv[1] === new URL(import.meta.url).pathname;

if (isMain) {
  bootstrap().catch((err: unknown) => {
    console.error('[main] Fatal bootstrap error:', err);
    process.exit(1);
  });
}
