# Reclaw

A long-running Telegram-fronted personal agent. Reclaw routes messages, schedules skills via cron, runs Claude Code subprocesses, and persists everything that needs to survive a restart in Redis. It's a thin, durable orchestrator around the Claude CLI — the intelligence lives in skills (markdown + cron triggers), not in this codebase.

```
┌──────────┐   message    ┌────────────┐   enqueue    ┌─────────┐   worker    ┌──────────┐
│ Telegram │ ───────────▶ │  router    │ ───────────▶ │ BullMQ  │ ──────────▶ │ handler  │
└──────────┘              └────────────┘              │ (Redis) │             └────┬─────┘
                                ▲                     └─────────┘                  │
                                │                          ▲                       │
                          ┌─────┴─────┐                    │                       ▼
                          │ scheduler │ ── enqueue ────────┘                ┌──────────────┐
                          │  (cron)   │                                     │  claude CLI  │
                          └───────────┘                                     │ (subprocess) │
                                ▲                                           └──────┬───────┘
                                │                                                  │
                          ┌─────┴──────┐                                            ▼
                          │ skill yaml │                                   stream → Telegram
                          │  watcher   │                                   write  → vault
                          └────────────┘                                   record → cortex
```

---

## Table of contents

- [Runtime model](#runtime-model)
- [BullMQ + Redis](#bullmq--redis) — the durable backbone
- [Workers](#workers) — the consumer side of every queue
- [Other Redis-resident state](#other-redis-resident-state)
- [Skills](#skills)
- [Learning loop](#learning-loop) — curriculum, recall rounds, FSRS over an append-only log
- [Sessions & multi-turn](#sessions--multi-turn)
- [Configuration](#configuration)
- [Operations](#operations)
- [Repo layout](#repo-layout)

---

## Runtime model

Reclaw is a single Bun process (`bun src/main.ts`) running as a systemd `--user` service. On boot, `main.ts:bootstrap` wires:

1. **Config** — Zod-validated env vars (`src/infra/config.ts`).
2. **Telegram adapter** — `grammy` long-polling, authorized-user gate, bounded PDF/Markdown text ingestion, and persistent opaque file uploads (`src/infra/telegram.ts`, `src/infra/document-text.ts`, `src/infra/pdf-text.ts`, `src/infra/upload-store.ts`).
3. **Six BullMQ queues** — chat, scheduled, reminder, research, podcast, and delivery (`src/infra/queue.ts`).
4. **Shared `ioredis` connection** — used by session store and quota tracker so they don't open separate sockets.
5. **Skill watcher** — `chokidar` on `workspace/skills/*.yaml` → emits a `SkillRegistry` (`src/infra/skill-watcher.ts`).
6. **Cron scheduler** — reconciles registry → arms `setTimeout` per skill cron, enqueues a `ScheduledJob` when fired (`src/orchestration/scheduler.ts`).
7. **Workers** — one BullMQ `Worker` per queue, all `concurrency: 1`, each wrapping a typed handler.
8. **Fugue reviews** — when configured, asks a Fugue host every five seconds which reviews wait, shows them with Approve and Reject, and sends the decision back. Reject asks why, and a reply to a review rejects it for that reason (`src/orchestration/fugue-reviews.ts`).
9. **tmux** — `/tmux` shows what runs in the tmux of this machine, and a reply to a pane is typed into the agent there. An agent that waits for an answer, ends with a question, or is done after ten minutes or more, is told of in the chat, with buttons for the answers that the chat may give. The others are given at the computer (`src/orchestration/tmux-desk.ts`).
10. **Telegram → router** — incoming messages are dispatched to slash-command handlers or enqueued as `ChatJob`s (`src/orchestration/message-router.ts`).

Two design rules to keep in mind:

- **Functional core / imperative shell.** `core/` is pure (job factories, parsers, state machines, schedule math). `infra/` and `orchestration/` perform I/O. Tests against `core/` never touch Redis or Claude.
- **Inject everything for testability.** `bootstrap()` accepts `BootstrapDeps` so production paths can be swapped for fakes in `main.test.ts`.

---

## BullMQ + Redis

BullMQ is the heart of reclaw. Every unit of work — a Telegram message, a fired cron, a delayed reminder — is a *job* dropped into Redis. A worker picks it up, runs the handler, and reports success/failure back to the queue. If the process crashes mid-job, BullMQ retries it on restart.

### Why BullMQ (and not just timers / in-process channels)

- **Durability across restarts.** systemd restarts, NixOS rebuilds, or crashes don't lose work. A scheduled job that fires at 07:00 will still run if reclaw was down at 06:59 and starts back up at 07:01 (within a per-skill validity window).
- **Retry with backoff.** Transient failures (network blips, NotebookLM hiccups) get exponential backoff for free.
- **Dead-letter visibility.** Jobs that fail past `attempts` end up in the failed sorted set, where the watchdog can spot them.
- **Per-queue concurrency control.** Reclaw runs every queue at `concurrency: 1` so we never have two Claude subprocesses fighting over the same session file.
- **Job schedulers (recurring jobs).** BullMQ's job-scheduler primitive replaces ad-hoc `setInterval` for user-created recurring reminders.

### Connection

Redis runs locally on the homelab at `localhost:6381` (the non-default port keeps it away from anything else, including dev Redis instances on 6380). Both BullMQ queues and the shared `ioredis` connection use this:

```ts
const connection = { host: config.redisHost, port: config.redisPort };
```

`maxRetriesPerRequest: null` is set on the shared connection so BullMQ doesn't trip its own internal "command queue" assertion when Redis hiccups.

### The six queues

| Queue name           | Job kind             | Trigger                                  | Concurrency | Lock duration | Retry policy                     |
|----------------------|----------------------|------------------------------------------|-------------|---------------|----------------------------------|
| `reclaw-chat`        | `ChatJob`            | Telegram user message                    | 1           | 20 min        | 3 attempts, exp 30s/60s/120s     |
| `reclaw-scheduled`   | `ScheduledJob`       | Cron fired by scheduler                  | 1           | 20 min        | 3 attempts, exp 30s/60s/120s     |
| `reclaw-reminder`    | `ReminderJob` *or* `RecurringReminderJob` | `/remind` command   | 1           | default       | 3 attempts, exp 30s/60s/120s     |
| `reclaw-research`    | `ResearchJobData`    | `/research` command                      | 1           | 60 min        | 3 attempts, exp 2m/4m/8m         |
| `reclaw-podcast`     | `PodcastJob`         | `/podcast` command                       | 1           | 20 min        | **No retry** (1 attempt)         |
| `reclaw-delivery`    | `DeliveryJob`        | Persisted chat/scheduled activity result | 1           | default       | 8 attempts, exp from 15s         |

Concurrency is intentionally `1` per queue. Chat additionally uses an `AsyncMutex` (`src/core/async-mutex.ts`) to protect its shared conversation session. Research and podcast use longer locks because NotebookLM work can legitimately run for ~30–45 minutes. Delivery is isolated so Telegram, session, and Cortex retries never consume an agent-execution slot.

### Job shapes

All jobs are discriminated unions in `src/core/types.ts`. The full set:

```ts
type Job =
  | ChatJob              // { kind: 'chat', id, userId, text, chatId, receivedAt, imagePaths?, documentPaths?, storedUploads? }
  | ScheduledJob         // { kind: 'scheduled', id, skillId, triggeredAt, validUntil }
  | ReminderJob          // { kind: 'reminder', id, chatId, text, createdAt, delayMs }
  | RecurringReminderJob // { kind: 'recurring-reminder', id, chatId, text, intervalMs, cronPattern?, schedulerId, ... }
  | ResearchJob          // { kind: 'research', id, chatId, topic, sourceHints, enqueuedAt }
  | PodcastJob;          // { kind: 'podcast', id, chatId, notePath, audioFormat, audioLength, enqueuedAt }
```

Every source job is parsed at the worker boundary with a Zod schema (`src/core/job-schemas.ts`). Versioned activity results and delivery jobs are separately parsed by `src/core/activity.ts`. These are trust boundaries — once parsed, handlers can rely on their types.

### Retention

Without retention bounds, completed/failed jobs accumulate in Redis indefinitely. The defaults are:

```ts
removeOnComplete: { age: 24 * 3600,     count: 100 }   // 24h or 100 most recent
removeOnFail:     { age: 7 * 24 * 3600, count: 200 }   // 7d  or 200 most recent
```

Failed jobs live longer so the user has time to read the dead-letter Telegram alert before the evidence is gone. Activity results and delivery jobs use a separate 30-day retention horizon so stable delivery IDs remain effective for the complete result lifetime.

### Dead-letter behavior

When a job exhausts its attempts, the worker's `failed` listener fires. `attachDeadLetterHandler` (in `src/orchestration/worker.ts`) sends a Telegram message of the form:

```
[reclaw] Job permanently failed after all retries.
Kind: scheduled
ID: scheduled:morning-briefing:2026-05-07T05-20-00.000Z
Error: <last error message>
```

For chat/reminder/research/podcast jobs the message goes to the originating `chatId`; for scheduled jobs it goes to all `authorizedUserIds`.

**Triage from Telegram — `/dlq`.** The scheduled queue's failed set is triaged against each job's validity window, the same `[triggeredAt, validUntil]` window the scheduled handler enforces:

| Kind         | Meaning                                              | Action                     |
|--------------|------------------------------------------------------|----------------------------|
| `fresh`      | Still inside its window: a retry would run the skill | `/dlq retry` re-queues it  |
| `stale`      | Window passed: the handler would discard a retry     | `/dlq clear` removes it    |
| `unreadable` | Job data no longer parses as a `ScheduledJob`        | `/dlq clear` removes it    |

`/dlq` alone changes nothing: it lists failures grouped by skill (fresh/stale split, last error) plus failed counts for the other queues, which it does not triage. Retry and clear re-read the failed set before acting, so running either twice is safe; a job that left the failed set in between is reported as already gone. Pure triage lives in `src/core/dead-letter.ts`, the orchestrator in `src/orchestration/dlq-command.ts`, the BullMQ adapter (`Queues.deadLetters`) in `src/infra/queue.ts`.

### Scheduled jobs: dedup, completion markers, catch-up

Scheduled jobs are the trickiest part of the queue layer because cron triggers, restarts, and dependent skills (`dependsOn` in skill YAML) all interact. Reclaw uses **two Redis markers per scheduled job** in addition to the BullMQ job itself:

| Key                                         | Set when                          | TTL    | Purpose                                                                 |
|---------------------------------------------|-----------------------------------|--------|-------------------------------------------------------------------------|
| `reclaw:sched-fired:<jobId>`                | `enqueueScheduled` is called      | 7 days | Survives BullMQ retention; idempotency for catch-up after restart       |
| `reclaw:sched-completed:<jobId>`            | Worker finishes successfully      | 7 days | Tells catch-up that dependents (skills with `dependsOn:`) can be enqueued |

The scheduler (`src/orchestration/scheduler.ts`) walks the registry on every reconcile and asks `decideCatchUp(fired, completed, ...)`:

- **Not fired** → enqueue the trigger job.
- **Fired but not completed** → skip; the in-flight worker's completion callback will resolve dependents.
- **Fired and completed but dependents unfired** → enqueue the dependents directly.

Completion marker and dependent enqueue failures now reject the source processor. Because the successful skill `ActivityResult` is already durable, BullMQ can retry those commits without rerunning the skill. Deterministic dependent IDs collapse duplicate enqueue attempts. The 7-day marker TTL is well past any skill's `validUntil` window.

`enqueueScheduled` also passes BullMQ's deduplication option:

```ts
{ jobId: job.id, deduplication: { id: job.skillId } }
```

so two cron firings of the same skill within a short window won't enqueue twice.

### Recurring reminders use BullMQ job schedulers

`/remind every Sunday at noon "weekly review"` creates a **job scheduler** rather than a one-off delayed job:

```ts
await reminder.upsertJobScheduler(
  schedulerId,
  job.cronPattern ? { pattern: job.cronPattern } : { every: job.intervalMs },
  { name: schedulerId, data: job },
);
```

BullMQ owns the next-run computation and re-enqueues a fresh `RecurringReminderJob` on each fire. `cancelRecurringReminder(schedulerId)` calls `removeJobScheduler` to stop it. `listRecurringReminders` enumerates schedulers and reconstructs human-readable rows from the stored template data.

One-off reminders (`/remind in 2 hours "..."`) just use `delay: delayMs` on a regular `add()` and disappear after firing.

### Research queue: long-running, checkpointed

Research jobs are special: they run a multi-stage state machine (`src/core/research-machine.ts`) inside the handler — fetch sources, filter, summarize, generate artifacts (NotebookLM podcast, mind map). Each successful stage calls `job.updateData()` to persist the new state into BullMQ's job data. If the worker crashes or hits `lockDuration`, BullMQ retries with the **last checkpointed state**, so the next attempt resumes from where it left off rather than restarting from scratch.

The handler is careful **not** to checkpoint the `failed` state — that lets BullMQ's retry mechanism do its job, and the next attempt picks up from the last *successful* checkpoint.

### Telegram ingress is durable and idempotent

The Telegram middleware awaits the message router. For queue-producing updates, the router does not resolve until BullMQ accepts the job. Each job uses Telegram's `update_id` as its stable identity:

```text
telegram:<update_id>:<chat|reminder|recurring|research|podcast|run>
```

If Redis or enqueueing fails, the middleware rejects, grammY polling stops before confirming that update, and systemd restarts Reclaw. Telegram can then redeliver the update; BullMQ's `jobId` uniqueness collapses a replay if the first enqueue actually succeeded.

Accepted chat jobs are never drained during startup. Waiting and delayed work survives service restarts. Photo inputs and bounded text from PDF or Markdown documents are atomically spooled under `~/.local/state/reclaw/images` with mode `0600` rather than `/tmp`, then removed through a durable file-cleanup delivery after successful chat execution. The shared document path classifies filename/MIME claims, streams downloads through a format-specific byte limit, line-prefixes every extracted line inside an explicitly untrusted envelope, and preserves stable update-derived spool identities. PDF ingress accepts up to 20 MB, verifies `%PDF-` magic bytes, and parses page-by-page in a killable `prlimit`-confined Bun subprocess (15s wall clock, 20s CPU, 2 GiB address space, 200 pages, 400,000 extracted characters). Markdown ingress accepts `.md`/`.markdown` or Markdown MIME types up to 1 MB, requires non-empty UTF-8 without binary, unsafe control, or bidi-control characters, and truncates decoded text at 400,000 characters. Expected supported-format content rejections receive explicit responses without enqueueing.

Other authenticated Telegram document types are retained as opaque user files under `~/.local/share/reclaw/uploads/`. They are capped at 20 MB, atomically written mode `0600` under a mode-`0700` directory, assigned an update-derived filename with only a bounded safe extension, and accompanied by exact original-name/MIME metadata. Reclaw does not execute or unpack them. `ChatJob.storedUploads` carries safe path metadata to the agent and is deliberately excluded from temporary attachment cleanup, so files such as `.skill` bundles remain available after the chat completes. See ADR 0012.

This boundary provides at-least-once ingress and idempotent queue acceptance, not exactly-once command delivery. A confirmation-send failure may replay a synchronous command or repeat its confirmation. Successful queued chat and scheduled agent executions are protected from downstream retry by ADR 0009.

---

## Durable activity results and delivery outbox

Chat and scheduled workers do not treat notification delivery as part of agent execution anymore. A successful agent run is converted into an immutable, versioned `ActivityResult` and stored with Redis `SET NX` before completion effects continue:

```text
source job → find ActivityResult
  missing → execute agent → persist result + complete delivery plan
  found   → reuse result; never execute agent again
             ↓
       enqueue stable DeliveryJobs
             ↓
  Telegram / session / Cortex / cleanup retries
```

Activity IDs derive from source kind plus source `JobId`. Delivery IDs derive from activity, delivery kind, and recipient/discriminator. Re-enqueueing after a crash therefore resolves to the same BullMQ delivery jobs.

`telegram-batch` deliveries checkpoint `nextOperation` and returned message IDs after each successful operation. Retries resume from that checkpoint, and delivered message IDs are mapped to chat-scoped backend/session references for reply routing. Chat lineage is committed synchronously with generation+revision CAS after the result is durable but before the serialized source job completes; the duplicate outbox commit is therefore safe even when delayed. File cleanup canonicalizes every target and rejects anything outside the Telegram attachment spool, including symlink escapes.

This prevents Telegram, session, Cortex, completion-marker, dependent-enqueue, and outbox failures from rerunning a persisted successful chat or scheduled agent. It does **not** claim exactly-once external effects: a crash between an arbitrary agent tool effect and result persistence can repeat the activity, and Telegram sends have an unavoidable send/checkpoint ambiguity window. Research and podcast require state/operation-level activity identities and remain separate work. See ADR 0009.

---

## Workers

Workers are the consumer side of every queue, defined in `src/orchestration/worker.ts` by `createWorkers(deps)`. One BullMQ `Worker` is constructed per queue, all at `concurrency: 1` and `autorun: false`, and the lifecycle of all six is bundled into a single asynchronous `Workers = { start, stop }` interface.

### The processor function

Every worker is constructed the same way:

```ts
workerFactory(queueName, processor, { connection, concurrency, lockDuration, stalledInterval, autorun: false })
```

The `processor` is the function BullMQ invokes per job. Source processors parse their input, execute or reuse a durable result, then expose failure to BullMQ by throwing:

```ts
async (job) => {
  const parsed = parseChatJob(job.data);
  if (!parsed.ok) throw new Error(parsed.error);
  const activityId = makeActivityId('chat', parsed.value.id);
  let result = await activityResults.find(activityId);
  if (result === null) {
    const outcome = await chatHandler(parsed.value);
    if (outcome.kind === 'failed') throwAgentFailure(outcome.failure);
    result = await activityResults.saveIfAbsent(buildResult(outcome));
  }
  await deliveryOutbox.enqueue(result.deliveries);
  return result.outcome;
}
```

Three things to note:

1. **The trust boundary is the Zod parser.** Job data goes through Redis as JSON, so it's untrusted on read. Once parsed, the handler can rely on the type.
2. **Typed failures determine retry ownership.** The agent runner returns the closed `AgentFailure` union. Retryable failures become ordinary errors; authentication, billing, configuration, and protocol failures become BullMQ `UnrecoverableError` values and dead-letter immediately. Once an activity result exists, infrastructure retry skips the expensive handler.
3. **The processor is an imperative shell.** It parses, loads/commits the immutable result, enqueues effects, and leaves execution logic to handlers.

A resumed chat discards its session and makes one fresh attempt only for `session-invalid`. Timeout, rate-limit, provider, process, and unknown failures preserve the session and defer to BullMQ rather than triggering a duplicate fresh execution. Backend-reported errors also override any partial narration streamed before failure. See ADR 0010.

**Chat turns can be stopped.** A chat turn's status message (`…`, then the throttled thinking/writing preview) carries an inline "⏹ Stop" button whose callback data is `stop:<turnId>` (`stopCallbackData` / `parseStopCallback`, `src/core/turn-stop.ts`). Every preview edit repeats the keyboard; the reply's final edit carries none, which removes the button, and a failed turn's stale status loses it too. A press arrives as a `callback_query`: the ingress authorizes the presser, parses the data and forwards it to `TurnStops` (`src/orchestration/turn-stops.ts`, keyed by chat + turn id), then answers the press with a toast ("Stopping…" or "That turn already finished."). The turn's `AbortSignal` makes the streaming runner kill the run (its whole scope) and return what it streamed so far as an `ok` result. The reply is that partial text plus "⏹ Stopped." (`stoppedReply`). A stopped turn is never retried, never falls back to another backend, and keeps its session. (Bot API message drafts with `can_stop` were tried first, in #27, and dropped: on the client the draft expired within seconds and never showed its button.)

### The factory pattern

`createWorkers` accepts a `workerFactory: WorkerFactory` so tests can inject a fake. The default is:

```ts
const defaultWorkerFactory: WorkerFactory = (name, processor, opts) => {
  const { Worker } = require('bullmq');   // dynamic require, not import
  return new Worker(name, processor, opts);
};
```

The dynamic `require` is deliberate — vitest's ESM loader and BullMQ's CJS interop don't get along, and tests never reach this path because they inject their own factory.

### Queue-specific differences

Most workers are identical except for handler + lock duration. Three have extra logic:

**Reminder worker** dispatches by `kind` because the queue accepts two job shapes:

```ts
match(kind)
  .with('reminder',           () => reminderHandler(parsedReminderJob))
  .with('recurring-reminder', () => recurringReminderHandler(parsedRecurringJob))
  .otherwise(...)
```

**Scheduled worker** persists the successful activity before completion commits:

```ts
const activity = await executeOrReuseScheduledActivity(job);
await deliveryOutbox.enqueue(activity.deliveries);
await markScheduledJobCompleted(job.id);
await onScheduledJobCompleted(job);
return activity.outcome;
```

Marker, outbox, or dependent-enqueue failure rejects the source job, but its retry reuses `activity` instead of running the skill again.

**Delivery worker** parses the closed `DeliveryJob` union and retries Telegram batches, chat-session saves, Cortex extraction, or source-file cleanup. Telegram batches checkpoint after every operation.

### Lock duration vs stalled interval

BullMQ's lock is a timer — the worker holds a Redis lock on the job and renews it periodically. If the process dies, the lock expires and the job goes back to `waiting`. If the handler runs longer than `lockDuration` without finishing, BullMQ thinks it's stalled and re-queues mid-execution, causing double-runs.

| Worker      | lockDuration | stalledInterval | Why                                                |
|-------------|--------------|-----------------|----------------------------------------------------|
| chat        | 20 min       | 20 min          | `CHAT_TIMEOUT_MS` is 1h but typical < 5min         |
| scheduled   | 20 min       | 20 min          | Skill prompts capped at `SCHEDULED_TIMEOUT_MS=20m` |
| reminder    | default      | default         | Pure Telegram send, milliseconds                   |
| delivery    | default      | default         | Short completion effects with independent retries |
| research    | 60 min       | 60 min          | NotebookLM + artifact gen can hit 30–45min         |
| podcast     | 20 min       | 20 min          | NotebookLM podcast generation                      |

`stalledInterval = lockDuration` keeps BullMQ from flagging a stall before the lock would naturally expire.

### Dead-letter wiring

After construction, every worker gets `attachDeadLetterHandler` attached:

```ts
worker.on('failed', async (job, err) => {
  const maxAttempts = job.opts?.attempts ?? defaultMaxAttempts;
  if (job.attemptsMade >= maxAttempts || err instanceof UnrecoverableError) {
    const msg = formatDeadLetterMessage(jobKind, job.id, err.message);
    for (const chatId of getChatIds(job.data)) {
      await telegram.sendMessage(chatId, msg);
    }
  }
});
worker.on('error', (e) => console.error(`[worker:${jobKind}]`, e));
```

`getChatIds` is what differs per worker: chat/reminder/research/podcast and recipient-specific deliveries pull `chatId` from job data; scheduled or non-recipient delivery failures fall back to all `authorizedUserIds`.

The `>=` comparison is important — `failed` fires on every retryable attempt, but the DLQ Telegram alert only goes out on the **final** failure. An `UnrecoverableError` is already final on its first invocation and therefore alerts immediately.

### The chat mutex sits above the workers

Chat handlers spawn the agent CLI (Claude, Pi or agy), which writes to the conversation's session file. Two concurrent spawns could corrupt it. So `main.ts` resolves the backend, model and containment for every chat run, then serializes the runs through an `AsyncMutex`:

```ts
function serialized<Args extends readonly unknown[], T>(
  run: (...args: Args) => Promise<T>,
): (...args: Args) => Promise<T> {
  const mutex = createAsyncMutex();
  return async (...args) => {
    const release = await mutex.acquire();
    try { return await run(...args); }
    finally { release(); }
  };
}

// createAgentRunners
runChatStreaming: serialized((opts, onChunk) =>
  runStreaming(...forBackend(serviceSelections)(opts), onChunk)),
```

This is **on top of** `concurrency: 1`. Queue concurrency only protects within one queue; the mutex protects across handlers. Scheduled jobs deliberately don't take the mutex — they spawn independent agent runs on disjoint activity/session lineages, so concurrency there is safe. `/mail` searches run one at a time through the same helper, with a mutex of their own, so they never wait for chat.

### Lifecycle

Construction is inert: every BullMQ worker receives `autorun: false`. `workers.start()` first awaits `waitUntilReady()` for all six Redis worker connections, with a ten-second deadline, and only then calls `run()` on every worker. Startup failure closes all inert workers and rejects bootstrap before Telegram ingress opens.

Both `start()` and `stop()` are idempotent shared promises. `stop()` closes all six workers and waits for their run loops to settle. Application shutdown closes Telegram ingress, the scheduler, and the skill watcher before draining workers, then closes queues and Redis. `Worker.close()` finishes the current job, but systemd's existing 15-second force-exit deadline still bounds the overall drain. See ADR 0008.

### Bootstrap ordering

Workers start **after** the skill watcher's initial load completes. Because construction is inert, catch-up jobs may be enqueued during registry loading but cannot be consumed against an empty registry. Bootstrap order:

```
construct inert workers → skillWatcher.start() → skillWatcher.ready()
→ workers.waitUntilReady() → workers.run() → telegram.start()
```

---

## Other Redis-resident state

Beyond BullMQ keys (`bull:*`), reclaw stores four other classes of data directly on the shared Redis:

### Conversation lineage — `reclaw-session-<chatId>`

Stores the selected backend conversation as a versioned aggregate with a 30-day TTL:

```json
{
  "schemaVersion": 1,
  "generation": 4,
  "revision": 2,
  "backend": "pi",
  "sessionId": "f1e2d3c4-...",
  "lastActivityAt": "2026-08-14T10:12:33Z"
}
```

`generation` advances when `/new` or an explicit reply selects another conversation. `revision` advances after each successful session commit within that generation. Session writes use an atomic generation+revision compare-and-set, so delayed work cannot resurrect a reset conversation or overwrite a newer turn. Legacy `{sessionId,lastActivityAt}` records migrate on read.

### Message → conversation — `reclaw-msg-conversation-<chatId>-<messageId>`

Maps a Telegram message to both the backend and session that produced it. Message IDs are scoped by chat because Telegram does not make them globally unique. Replying to a mapped message atomically starts a new generation from that conversation. Separately, Telegram ingress captures the replied-to message text or caption from the update into a bounded `ReplyContext` (maximum 4096 characters) carried by `ChatJob`; this preserves explicit quoted context even when the message has no saved session mapping. Telegram has no general API for fetching a message later by ID. Old unscoped `reclaw-msg-session-<messageId>` values are intentionally ignored because they cannot prove chat ownership and message IDs can collide across chats.

Generation-changing mutations also use `reclaw-conversation-mutation-<chatId>-<encodedUpdateId>` records. This makes `/new` and reply selection idempotent when Telegram redelivers an update after a Redis success but before acknowledgement.

### NotebookLM quota — `reclaw:nblm-quota:<YYYY-MM-DD>`

Daily counter of NotebookLM chat operations. `INCRBY` for atomic increments, 25-hour TTL so it auto-resets cleanly past midnight. The research handler refuses to enqueue when remaining < 5 (FR-072). Inspect with:

```bash
redis-cli -p 6381 get "reclaw:nblm-quota:$(date -u +%Y-%m-%d)"
```

### Shown Fugue reviews — `reclaw:fugue-reviews`

A hash with one entry for each Fugue review in the chat, by the token its buttons carry: which run and gate, the text, the messages, the questions why it is rejected, and what was decided. An entry is written before the first message is sent and removed when the run has ended, so a restart does not forget a review (ADRs 0027, 0031).

### Key reference (everything reclaw writes to Redis)

| Key pattern                                  | Purpose                                  | Owner                        |
|----------------------------------------------|------------------------------------------|------------------------------|
| `bull:reclaw-<queue>:*`                      | BullMQ internals                         | bullmq                       |
| `reclaw:sched-fired:<jobId>`                 | Scheduled-job idempotency marker         | `infra/queue.ts`             |
| `reclaw:sched-completed:<jobId>`             | Scheduled-job dependency resolution      | `infra/queue.ts`             |
| `reclaw:nblm-quota:<YYYY-MM-DD>`             | Daily NotebookLM usage counter           | `infra/quota-tracker.ts`     |
| `reclaw:fugue-reviews`                       | Fugue reviews in the chat                | `infra/shown-reviews.ts`     |
| `reclaw-session-<chatId>`                    | Versioned conversation lineage            | `infra/session-store.ts`     |
| `reclaw-conversation-mutation-<chatId>-*`     | Idempotent generation transition          | `infra/session-store.ts`     |
| `reclaw-msg-conversation-<chatId>-<messageId>` | Scoped backend/session reply reference   | `infra/session-store.ts`     |

---

## Skills

A skill is a YAML file in `workspace/skills/`. The schema is defined in `src/core/skill-config.ts` (`SkillConfigSchema`):

```yaml
name: Morning Briefing            # required — human-readable label (logs only)
schedule: "20 7 * * 1-5"          # cron, or null for on-demand/dependent-only. Server-local time.
permissionProfile: scheduled      # required — 'scheduled', 'web-reader' (reads the open web; sandboxed) or 'chat'
files: { read: [], write: [] }    # optional, web-reader only — the files its sandbox contains
hostAccess: true                  # optional, never web-reader — its commands need systemd, sudo or localhost; see Running on agy
hostInputs: [git-activity]        # optional — host-collected data interpolated as a prompt variable; see below
environment: [GARMIN_EMAIL]       # optional — closed, explicit service-environment grants
validityWindowMinutes: 60         # optional (default 30) — catch-up discards a fire older than this
timeout: 600                      # optional SECONDS. OMIT to inherit SCHEDULED_TIMEOUT_MS (20 min).
dependsOn: garmin-sync            # optional — run after this skill completes; requires schedule: null
backend: claude                   # optional — 'claude', 'pi' or 'agy'; omit to use AGENT_BACKEND
model: sonnet                     # optional — Claude model/id or Pi model/provider; ONLY with backend: claude or backend: pi
fallback: [{ backend: claude, model: sonnet }, pi]  # optional — one target or an ordered list; see below
promptTemplate: |                 # required — {{variable}} interpolation, see below
  {{scheduledPreamble}}
  ...
```

Key facts that bite people:

- **The skill `id` is the filename** (minus `.yaml`), not a field. An `id:` key is permitted only if it *matches* the filename (validated) — otherwise the parse fails. Don't add one.
- **A skill that reads the open web must be `web-reader`** (a test checks it). It runs in a bubblewrap sandbox with an empty home, no `sudo`, Docker, systemd or Redis, and a network that reaches public web addresses only. It sees just the paths in `files:`, e.g. `write: [~/.cache/reclaw/seen.txt]`; a trailing slash means a directory, and only `~/.cache/reclaw/` and the vault can be written. It has no cortex memory, and replies do not resume its session. The host needs `bwrap` and `socat` on the service's PATH; without them the run fails, it is never run unsandboxed. All three backends can run sandboxed; on agy, Reclaw's sandbox wraps the whole process and agy's own command sandbox is off. `parseSkillConfig` refuses any named `backend` or `fallback` that cannot run sandboxed, and `src/infra/workspace-skills.test.ts` enforces that every workspace `web-reader` skill (paused included) has a `fallback` on another backend under every `AGENT_BACKEND`. Six follow `AGENT_BACKEND` (so agy is a primary when selected) and the two Pi-pinned ones stay on Pi with Claude fallback. See [ADR 0017](docs/adr/0017-web-reader-sandbox.md) and [ADR 0028](docs/adr/0028-agy-backend.md).
- **`timeout` is seconds and is a ceiling, not an extension.** Setting it *lowers* the cap from the 20-minute default. Omit it for anything heavy. (A schema default used to silently cap field-less skills at 120s; that was fixed — omitting now correctly inherits the 20-minute `SCHEDULED_TIMEOUT_MS`.)
- **A new script skill runs after a restart.** Reclaw loads every `script:` when it starts. One that comes later, or a `script:` that is changed to another file, waits, and so does what depends on it, because it would run on the modules of before the update; the log names it. When its time passed in the meantime, it runs at the restart, within its validity window. Other YAML changes and prompt skills are still picked up at once ([ADR 0032](docs/adr/0032-scripts-are-loaded-at-the-start.md)).
- **`dependsOn` needs `schedule: null`.** A skill can't both be cron-scheduled and be a dependent. Chains cascade (`A → B → C`) and are restart-safe via completion markers.
- **`model` requires `backend: claude` or `backend: pi`.** On Claude it becomes `claude --model <value>` (`src/core/model-selection.ts`); without it, Claude runs use `RECLAW_CLAUDE_MODEL`, and if that is unset too, the CLI default (`~/.claude/settings.json` `model`), where changing your interactive `/model` default changes every unpinned skill. Full ids use hyphens (`claude-opus-5-5`); a dotted id fails the parse. On Pi it is `<model>[:thinking]` or `<provider>/<model>[:thinking]`, overriding `RECLAW_PI_PROVIDER` / `RECLAW_PI_MODEL` for that target. A model with no `backend`, or with `backend: agy`, fails the parse: agy has one service-wide model (`RECLAW_AGY_MODEL`), and a model without an explicit backend would follow `AGENT_BACKEND`. A reply to a skill's message resumes its session on `RECLAW_CLAUDE_MODEL` when that is set; otherwise `claude --resume` keeps the session's model.
- **`fallback` reruns the skill on the next target in its list — only when the one tried cannot serve:**
  - **Provider or backend down:** usage quota spent (`provider-quota-exhausted`, e.g. "You've hit your session limit"), rate limit, provider unreachable (Pi's `Connection error.`), auth or billing. Every other target on that backend is skipped; for Pi, only targets on the same provider (a Copilot quota does not skip a local desktop Pi target, and a bare `pi` target counts as `RECLAW_PI_PROVIDER`). A missing or broken CLI (`configuration` or `spawn`) rules out the whole backend, including every Pi provider.
  - **Model refused** (`model-unavailable`): only that target is ruled out, so another model on the same backend is tried.
  - **No fallback on task failures** such as timeouts or agent errors, because those would most likely repeat elsewhere at double the cost.
  - **The message is marked:** it starts with `⚠️ Fallback: ran on <target> — <why the primary did not serve>` (an `ALL_CLEAR` stays silent), and replies resume the fallback's session.
  - **Models don't carry across:** a Claude `model:` never follows the run to Pi or agy; a bare `pi` uses `RECLAW_PI_PROVIDER` / `RECLAW_PI_MODEL`, and agy uses `RECLAW_AGY_MODEL`.
  - **If every target fails,** the last failure is reported and decides whether BullMQ retries the whole chain.
  - **Name another backend or Pi provider in the list.** If every entry is in the same failure domain as the skill's first target (the same backend, or the same Pi provider), an outage still stops it; the log says so when the skill loads.

  The decision is pure: `src/core/backend-fallback.ts` (ADR 0016). Current wiring: skills that follow `AGENT_BACKEND` use `[{ backend: claude, model: sonnet }, pi]`, which works whichever of the three backends `AGENT_BACKEND` names; skills pinned to `backend: pi` fall back to `{ backend: claude, model: sonnet }`; the unpinned `web-reader` skills use the same fallback chain, while the two Pi-pinned `web-reader` skills stay on `backend: pi`; the four GitHub-activity skills follow `AGENT_BACKEND` with the same chain and get their data from the host `git-activity` input.
- **A spent usage window is not retryable** (`agentFailurePolicy`): BullMQ's minute-scale backoff can't outlast an hours-long reset. A chat reply that hits it gets "⏳ claude is out of usage (… resets 2:50pm)" instead of "Please try again", unless the chat fallback (`RECLAW_CHAT_FALLBACK`, see [Sessions & multi-turn](#sessions--multi-turn)) answers it first.
- **Host inputs** are collected on the host before a scheduled prompt run and interpolated as typed variables: `merge-desk-list` → `{{mergeDeskList}}`, `evolve-digest` → `{{evolveDigestPath}}`, and `git-activity` → `{{gitActivity}}` (a messages or per-branch counts digest with open PRs, or a `(git-activity failed: ...)` / `(git-activity incomplete — ...)` block). A `web-reader` or script skill takes none. The scheduled handler passes the skill id and configured timezone so local-day and previous-month cutoffs follow the user's timezone.
- **`promptTemplate` variables:** `{{date}}`, `{{dayOfWeek}}`, `{{scheduledPreamble}}` (the canonical "automated job / ALL_CLEAR" contract — prefer it over hand-writing that boilerplate), `{{latitude}}`/`{{longitude}}`/`{{timezone}}`/`{{locationName}}`, `{{workspacePath}}` (a.k.a. `{{cwd}}`), `{{mergeDeskList}}`, `{{evolveDigestPath}}`, and `{{gitActivity}}`. Unknown `{{vars}}` are left verbatim.
- **Personality is not a template variable.** Every run, chat and scheduled, gets `personality.md` as its system prompt (`--append-system-prompt`); a scheduled run's then says `Reclaw scheduled skill run: <skill-id>`, and a web-reader's describes its sandbox. A template that still names `{{personality}}` fails to load, with an error saying so. Keeping instructions out of the prompt matters because cortex's per-prompt memory recall ranks memories against the prompt text.
- **`ALL_CLEAR` suppression is exact-match:** a scheduled run whose trimmed output is exactly `ALL_CLEAR` sends nothing. Any stray backtick or formatting defeats it and pages the user.

`SkillWatcher` (`src/infra/skill-watcher.ts`) tails the directory and emits a fresh `SkillRegistry` on every change. The cron scheduler reconciles to the new registry: arms timers for new skills, cancels removed ones, leaves unchanged ones alone.

When a cron fires, the scheduler builds a `ScheduledJob` and calls `enqueueScheduled`. The scheduled handler interpolates the prompt, resolves the tool allowlist for the `permissionProfile` (`src/core/permissions.ts`), and spawns the agent subprocess. The worker persists its result, then the delivery queue sends output to all authorized users.

**Capability note (security):** every backend enforces the semantic tool list. Interactive Telegram chat intentionally uses the broad personal-agent profile: filesystem editing/search, Bash, web access, memory, skills, and subagents. Claude maps this to native `Task`/`Skill` capabilities; Pi maps it to its installed `subagent` extension and discovers installed skills such as `obsidian-vault`; agy gets its own names for the tools, and the skills in `RECLAW_AGY_SKILLS`. Scheduled execution defaults to the smaller Read/Write/Bash/web/memory profile and does not inherit interactive delegation. Claude uses `--permission-mode dontAsk`, `--tools`, and `--allowedTools`; Pi uses `--tools`; an empty list maps to Claude `--tools ""` or Pi `--no-tools`. Agent subprocesses receive a closed runtime/provider environment rather than the complete service environment. Credential-dependent scheduled skills must declare closed `environment` grants, and unknown names invalidate the skill. For chat and `scheduled` runs this is ambient-authority reduction, not an OS sandbox: an agent with Bash/Read still runs as Reclaw's Unix user (ADR 0005). Only `web-reader` runs are sandboxed (ADR 0017), on all three backends.

### Running on agy

`agy` is Google's Antigravity CLI (ADR 0028). Use it as the service's backend (`AGENT_BACKEND=agy`), for one skill (`backend: agy`), or in a `fallback:` or `RECLAW_CHAT_FALLBACK` list. Sign in once on the host, over SSH: `agy login --no-browser`.

It differs from Claude and Pi in what a run can reach, because an ordinary agy run executes commands in a sandbox of its own, which reclaw turns off only for a skill with `hostAccess: true`:

| On agy | |
|---|---|
| **Works** | Files (the vault, `~/.cache/reclaw`), `bun`/`git`/`jq`/`curl`/`nix`, HTTPS and web search (in a run with a web tool), subagents, skills, resumed sessions, memory through the cortex CLI |
| **Out of reach for commands** | `sudo`, `systemctl`, `journalctl`, Docker, `~/.config` (except a chat run's GitHub CLI config), and everything on localhost or addressed by IP (Redis, the Kubernetes API) |
| **GitHub** | A chat run with a web tool gets the GitHub CLI's config (`~/.config/gh`, or `$XDG_CONFIG_HOME/gh`) read-only, so it pushes over HTTPS with `gh`'s credential helper and opens pull requests; SSH stays out of reach and scheduled sandboxed runs get no GitHub login (a reply to one continues as a chat turn and does; a scheduled `hostAccess` run is on the host, where `gh` already is) |
| **`web-reader`** | Runs through Reclaw's outer bubblewrap sandbox (ADR 0017), with agy's own command sandbox off, a sanitized access token, a read-only run directory and the egress proxy |

A `web-reader` run on agy keeps ADR 0017's filesystem, egress and login boundaries: Reclaw mounts only the skill's grants and a read-only run directory, hides the host's `~/.gemini/antigravity-cli` brain, history and settings, passes only a sanitized token file plus the empty session flag agy requires, and disables agy's inner command sandbox so commands run in the outer one. The agent is told to use `curl` for WebFetch.

`evening-journal`, `insights-engine`, `monthly-review`, and `weekly-review` get their GitHub activity from the host-collected `git-activity` input rather than from `gh` inside the sandbox. The host runs `gh api` with its own GitHub login before the run (through `execFile` argument arrays, never a shell), so those skills follow `AGENT_BACKEND` and can run on agy too; their prompts treat commit titles, branch names, pull request titles and error text as untrusted data. An agy chat with a web tool can also use `gh` itself: its config is mounted read-only and pushes go over HTTPS, because SSH is unreachable in the sandbox.

A conversation keeps the tools and system prompt it started with. A reply to a scheduled skill's message therefore has that skill's smaller tool set; `/new` starts one with all of chat's. A scheduled sandboxed run is told that the reply, which continues as a chat turn in the same sandbox, gets the GitHub login.

**`hostAccess: true`** is for a skill whose job is the second row. On agy its commands run on the host without the sandbox, with all the user can do, passwordless `sudo` included; on Claude and Pi they always do. `homelab-watchdog` and `skill-quality-monitor` have it, and a test keeps the list to those two. A `web-reader` skill cannot have it, and a script skill does not need it. It is for the skill's own run: on agy, a reply to its message is a chat turn in the sandbox again, so it cannot restart a service. `credential-health` runs as an in-process script skill instead: it spawns `scripts/credential-health.ts` on the host, so probing the host's own logins (including `agy usage`, which fails on the sandbox's read-only `~/.gemini/antigravity-cli`) needs no `hostAccess` and no unsandboxed LLM run.

Skills are not part of this repo — they live in the workspace at `~/dev/claude-plugins/reclaw/workspace/skills/`. See the workspace's `CLAUDE.md` for skill conventions.

---

## Learning loop

A curriculum learning system over the vault (`<vault>/learning/curriculum/`): master learning notes read one lesson a day, recall cards answered in free text over Telegram, FSRS scheduling. Vocabulary: [CONTEXT.md](CONTEXT.md). Design note: `<vault>/reclaw/skills/learning-loop.md`.

`<vault>` is the Obsidian vault root. The scripts read it from `RECLAW_VAULT_ROOT` (default `~/dev/notes/remotevault`). The service reads it from `OBSIDIAN_VAULT_PATH` (see [Configuration](#configuration)).

- **One command surface:** `bun scripts/learn.ts <status|lesson|read|round|grade|suspend|unsuspend|build-next|feynman|feynman-log|validate>` — prints JSON; refuses (exit 1, nothing written) on an unknown card/round or a corrupt log. `grade … --answer -` reads the answer from stdin (skills pass it through a quoted heredoc).
- **State:** only the append-only `<vault>/learning/curriculum/.state/study-log.jsonl` (`STUDY_LOG_PATH`). Card schedules, reading progress and stats are a pure fold (`src/core/study-plan.ts`, ts-fsrs with fuzz off → deterministic). Models grade answers; the core decides what a grade means.
- **Skills:** `learn-lesson` (07:00), `learn-recall` (11:30/15:30/19:30), `learn-feynman` (Sun 17:00), `curriculum-builder` (02:30, builds the next note when fewer than `buildBuffer` built topics are unread). `learn-lesson`, `learn-recall` and `learn-feynman` follow `AGENT_BACKEND`, with `fallback: [{ backend: claude, model: sonnet }, pi]`; `curriculum-builder` is a `web-reader` skill and follows `AGENT_BACKEND` with the same fallback. A missed builder night is absorbed by the 3-topic buffer. Replies to their messages resume the skill session, which then calls `learn.ts`.
- **Notes** are validated by `parseMasterNote` (strict format, all-or-nothing). Authoring spec: `workspace/skills/shared/master-note-guide.md`. Domain MOCs are generated: `bun scripts/curriculum-mocs.ts`.
- **Dry-run anything** against a copy: `RECLAW_VAULT_ROOT=/tmp/vault-copy bun scripts/learn.ts …`.

---

## Sessions & multi-turn

See `docs/multi-turn-sessions.md` for the full flow. Briefly:

1. Ingress snapshots `{generation, revision, backend, sessionId}` into every `ChatJob`.
2. At processing, queued work rebases onto the latest revision only if its captured generation/backend is still current.
3. Successful agent sessions commit with atomic generation+revision CAS before the source job completes.
4. `/new` idempotently advances to a fresh generation; stale completions may still deliver their requested answer but cannot change current conversation state.
5. Replying to a mapped message advances a new generation from that message's backend/session.
6. Replied-to text/captions are bounded at ingress and included as delimited historical prompt context, whether or not a session mapping exists.
7. Only a typed `session-invalid` failure permits one fresh retry on the same backend; it does not pre-emptively delete lineage.
8. **Chat fallback:** with `RECLAW_CHAT_FALLBACK` set, a turn whose target cannot serve reruns on the next one in the list — the same rules as a skill's `fallback:`, and never on task failures such as timeouts. The answer starts with `⚠️ Fallback: ran on <target> — <reason>`. Another model or provider on the same backend resumes the conversation. Another backend starts fresh: the answer says the earlier context did not carry over, and the commit moves the conversation onto that backend for the rest of the generation. `/new` returns to `AGENT_BACKEND`, and replying to an older message still resumes its original session. ADRs 0015 and 0016.

---

## Configuration

All config is env-driven (no config file). See `src/infra/config.ts` for the Zod schema. Key vars:

| Var                              | Default                | Notes                                                  |
|----------------------------------|------------------------|--------------------------------------------------------|
| `TELEGRAM_TOKEN`                 | required               | grammy bot token                                       |
| `AUTHORIZED_USER_IDS`            | required               | Comma-separated Telegram user IDs                      |
| `REDIS_HOST` / `REDIS_PORT`      | `localhost` / `6379`   | Reclaw on homelab uses `6381`                          |
| `WORKSPACE_PATH`                 | `/workspace`           | Where personality.md and skills/ live                  |
| `SKILLS_DIR`                     | `/workspace/skills`    | Watched by chokidar (default does not follow `WORKSPACE_PATH`) |
| `PERSONALITY_PATH`               | `/workspace/personality.md` | Personality prompt file                           |
| `SCRIPTS_DIR`                    | repo `scripts/`        | Exposed to skill templates as `{{scriptsDir}}`         |
| `CHAT_TIMEOUT_MS`                | `3_600_000` (1h)       | Max chat subprocess lifetime                           |
| `SCHEDULED_TIMEOUT_MS`           | `1_200_000` (20m)      | Max scheduled subprocess lifetime                      |
| `OBSIDIAN_VAULT_PATH`            | optional               | Canonical root for research, `/ask`, and `/podcast`; falls back to workspace path |
| `NOTEBOOKLM_AUTH_TOKEN` + `NOTEBOOKLM_COOKIES` | optional   | Token-based NotebookLM auth                            |
| `GOOGLE_EMAIL` + `GOOGLE_PASSWORD`             | optional   | Fallback NotebookLM auto-login                         |
| `GMAIL_CLIENT_ID` + `GMAIL_CLIENT_SECRET`      | optional   | OAuth client for `/mail` (read-only Gmail). `/mail` is off without them; setting only one stops startup. Log in with `bun scripts/gmail-login.ts`; Google ends the login after 7 days while the app is in "Testing" mode. ADR 0018 |
| `FUGUE_URL` + `FUGUE_TOKEN`      | optional               | A [Fugue](https://github.com/peterstorm/fugue) host (0.27.0 or later, with `HITL_REVIEWS_VIA_API=true`) whose reviews are shown in the chat, and a **team** token for it. The URL is `https://`, or `http://` on this machine. Setting only one stops startup. ADR 0027 |
| `GEMINI_API_KEY`                 | optional               | Used by research LLM adapter                           |
| `AGENT_BACKEND`                 | `claude`               | Agent subprocess backend: `claude`, `pi` or `agy`      |
| `RECLAW_CLAUDE_MODEL`           | unset                  | `claude --model` for every Claude run that names no model of its own (chat, skills, research); unset means the Claude CLI default, which your interactive `/model` changes |
| `RECLAW_PI_PROVIDER`            | unset                  | Optional Pi `--provider`; unset means use Pi defaults. A pi target pinned as `<provider>/<model>` overrides it for that target |
| `RECLAW_PI_MODEL`               | unset                  | Optional Pi `--model` (Pi runs only); unset means use Pi defaults. A pi target with a model override uses it for that target instead |
| `RECLAW_PI_SCHEDULED_MODEL`     | unset                  | Optional Pi `--model` for **scheduled skills only** (chat keeps `RECLAW_PI_MODEL`); provider shared; unset means scheduled runs use `RECLAW_PI_MODEL` |
| `RECLAW_AGY_MODEL`              | unset                  | Optional `agy --model` (agy runs only), an id from `agy models` such as `gemini-helium-high`; unset means agy's own default |
| `RECLAW_AGY_SKILLS`             | unset                  | Skill directories an agy chat can use: absolute paths separated by `:`. agy finds none of the skills installed for Claude or Pi |
| `RECLAW_TMUX_NOTICES`           | `on`                   | `off`: the chat is not told of an agent in tmux that asks something or is done. `/tmux` still works. ADR 0036 |
| `RECLAW_CHAT_FALLBACK`          | unset                  | Where a chat turn reruns when its target cannot serve: a comma-separated list of `pi`, `agy`, `claude`, `claude:<model>`, `pi:<model>` or `pi:<provider>/<model>` (Pi may end in `:<thinking>`), tried in order, e.g. `claude:sonnet,pi:github-copilot/claude-sonnet-5.5:medium,pi:desktop-vllm/deepseek-v4.1-flash-1214-duo-tp2:max`. Unset means no chat fallback; a list with no target in another backend or Pi provider failure domain is accepted and logged as inert at startup |
| `RECLAW_CHAT_FALLBACK_BACKEND` + `RECLAW_CHAT_FALLBACK_MODEL` | unset | Older one-target form of `RECLAW_CHAT_FALLBACK`; setting both forms is an error |
| `LATITUDE` / `LONGITUDE` / `TZ_NAME` (else `TZ`) / `LOCATION_NAME` | Copenhagen defaults | Weather, sun-time skills |

Pi model override example for trying DeepSeek v4 Flash through reclaw:

```env
AGENT_BACKEND=pi
RECLAW_PI_PROVIDER=deepseek
RECLAW_PI_MODEL=deepseek-v4-flash
```

Leave `RECLAW_PI_PROVIDER` and `RECLAW_PI_MODEL` unset/blank to use Pi's own default provider/model from `~/.pi/agent/settings.json` (currently whatever Pi was last configured to use). Pi DeepSeek auth is separate: configure `DEEPSEEK_API_KEY` or store the key via Pi's `/login`.

---

## Operations

### Run / build / test

```bash
bun src/main.ts        # start (production runs via systemd --user as `reclaw`)
bun run test           # vitest unit tests
bun run test:watch
bun run build          # tsc --noEmit: type-checks src/, scripts/ and ops/ (one tsconfig, no emit)
bun run lint           # biome
bun run format
```

### Inspect Redis

```bash
# All BullMQ queues
redis-cli -p 6381 keys 'bull:reclaw-*' | sort

# Failed jobs in a queue (sorted set — use ZCARD/ZRANGE, NOT LLEN)
redis-cli -p 6381 ZCARD bull:reclaw-scheduled:failed
redis-cli -p 6381 ZRANGE bull:reclaw-scheduled:failed 0 -1

# Active sessions
redis-cli -p 6381 keys 'reclaw-session-*'

# Today's NotebookLM quota
redis-cli -p 6381 get "reclaw:nblm-quota:$(date -u +%Y-%m-%d)"

# Scheduled-job markers
redis-cli -p 6381 keys 'reclaw:sched-*'
```

### Queue health (one-liner)

```bash
for q in chat scheduled reminder research podcast; do
  printf "%-10s waiting=%s active=%s failed=%s\n" "$q" \
    "$(redis-cli -p 6381 ZCARD bull:reclaw-$q:waiting 2>/dev/null || echo -)" \
    "$(redis-cli -p 6381 ZCARD bull:reclaw-$q:active 2>/dev/null || echo -)" \
    "$(redis-cli -p 6381 ZCARD bull:reclaw-$q:failed 2>/dev/null || echo -)"
done
```

### Service control

```bash
systemctl --user status reclaw
systemctl --user restart reclaw
journalctl --user -u reclaw -f
```

The homelab-watchdog skill alerts on Redis unreachable, reclaw inactive, or DLQ accumulation.

---

## Repo layout

```
src/
  main.ts                     # bootstrap — wires everything
  core/                       # pure logic (no I/O) — heavily unit-tested
    types.ts                  # Job discriminated union, branded IDs
    stored-upload.ts          # validated permanent-upload metadata and naming policy
    activity.ts               # ActivityResult + DeliveryJob ADTs and codecs
    agent-failure.ts          # typed agent failures + retry/session policy
    job-schemas.ts            # Source-job Zod parsers at worker boundary
    schedule.ts               # cron math, validity windows
    research-machine.ts       # research-state transitions (pure)
    research-types.ts         # research state machine types
    session.ts                # conversation lineage/reference codecs + keys
    async-mutex.ts            # serializes Claude subprocess spawns
    permissions.ts            # backend-neutral tool policy
    agent-environment.ts      # closed subprocess environment + skill grant policy
    vault-path.ts             # branded, strict vault-relative path parser
    fugue-review.ts           # Fugue's answers, the review message, and what it says next (ADR 0027)
    tmux-screen.ts            # reads an agent's screen: does it work, and may its input box be typed into (ADR 0033)
    tmux-menu.ts              # reads what an agent asks, and which answers the chat may give (ADR 0036)
    tmux-watch.ts             # when an agent in tmux is worth a message (ADR 0036)
    tmux-pane.ts              # tmux panes, the messages about them, and what a reply types (ADR 0033)
    error-message.ts          # message of any thrown value, shared by adapters
    is-record.ts              # unknown → readable-object guard for parsing wire and thrown values
    git-activity.ts           # host git-activity profiles, gh argv, JSONL parsers, dedupe, formatting
    ...
  infra/                      # I/O adapters
    config.ts                 # env → AppConfig (Zod)
    vault-workspace.ts        # canonical root containment + symlink escape checks
    telegram.ts               # grammy adapter: polling lifecycle + handler wiring
    telegram-ingress.ts       # ingress gate (phase + update/lifecycle views), per-update handlers, spooling
    telegram-send.ts          # send/edit/chunked send, rate-limit retry, HTML fallback
    telegram-download.ts      # fetch-only photo + size-capped document downloads (returns bytes, never writes)
    telegram-spool.ts         # attachment spool dir + atomic writes
    document-text.ts          # supported-document policy, decoding, and untrusted envelope
    pdf-text.ts               # confined PDF.js extraction used by document ingress
    upload-store.ts           # atomic persistent opaque-file storage + metadata sidecars
    queue.ts                  # BullMQ source queues + delivery outbox
    queue-read-models.ts      # pure BullMQ record → queue view projections and their types
    activity-store.ts         # immutable Redis ActivityResult repository
    session-store.ts          # Redis generation transitions + revision CAS
    shared-redis.ts           # one Redis connection for several stores, opened lazily, closed once
    quota-tracker.ts          # NotebookLM daily quota
    skill-watcher.ts          # chokidar on skills/*.yaml + per-file debounce/ready settle tracker
    agent-backends/           # claude, pi + agy backends behind one runner (spawn, parse, stream)
    notebooklm-client.ts      # research/podcast adapter
    fugue-client.ts           # reads the reviews of a Fugue host and sends decisions (ADR 0027)
    shown-reviews.ts          # Redis hash with the Fugue reviews in the chat
    tmux.ts                   # lists, captures and types into tmux panes through the tmux client (ADR 0033)
    gmail-client.ts           # read-only Gmail: token renewal, search, read one (ADR 0018)
    gmail-login-store.ts      # the 0600 login file scripts/gmail-login.ts writes
    isolated-model.ts         # Claude runs without tools, MCP, hooks or transcript, for untrusted text
    enable-banking.ts         # bank accounts over PSD2: consent, balances, transactions (ADR 0020)
    bank-ledger.ts            # SQLite file with every booked transaction ever read
    category-note.ts          # reads the user's spending categories from the vault (ADR 0021)
    nemlig.ts                 # the user's own nemlig.com orders, read as the website does (ADR 0022)
    nemlig-meals.ts           # recipes, delivery times and the basket at nemlig.com; cannot order (ADR 0030)
    recipe-sites.ts           # reads pages of the four recipe sites, and of no other (ADR 0030)
    food-ports.ts             # what the food plan reads and writes, opened for one piece of work (ADR 0030)
    dish-history.ts           # SQLite file with the dishes suggested and bought
    food-plan-note.ts         # reads the user's food plan settings from the vault (ADR 0030)
    netto.ts                  # the user's own Netto+ receipts, read as the app does (ADR 0023)
    coop.ts                   # the user's own Coop receipts, read as the app does (ADR 0024)
    prej.ts                   # shop prices from a Danish price service (ADR 0026)
    price-history.ts          # SQLite file with the prices of each day
    watchlist-note.ts         # reads the user's grocery watchlist from the vault (ADR 0026)
    generated-notes.ts        # writes notes that code makes whole, only those that changed (ADR 0029)
    store-request.ts          # one request to a store account, shared by the store adapters
    stores.ts                 # which adapter reads which store
    grocery-ledger.ts         # SQLite file with every receipt read, and the store logins
    research-llm-client.ts    # Gemini for research summarization
    vault-writer.ts           # write notes into Obsidian vault
    cortex-extract.ts         # post-session cortex extraction trigger
    git-activity.ts           # host gh adapter for git-activity (execFile, bounded concurrency, deadline)
    skill-quality.ts          # cortex-recorded skill outcome metrics
  orchestration/              # glue between infra + core
    message-router.ts         # Telegram message → command or ChatJob
    mail-handler.ts           # /mail: plan, search, read each email in isolation, check quotes
    fugue-reviews.ts          # shows Fugue's open reviews, sends decisions, follows the runs (ADRs 0027, 0031)
    tmux-desk.ts              # /tmux, replies to a pane, answers to an agent, and notices (ADR 0033, 0036)
    polling.ts                # one thing over and over, without overlap, until stopped
    bank-sync.ts              # link a bank, accept the consent, sync accounts into the ledger
    bank-summary.ts           # the monthly and the daily spending message (ADRs 0021, 0025, 0035)
    spending-notes.ts         # the spending history in the vault: an overview and a note per month (ADR 0029)
    grocery-sync.ts           # reads new store receipts into the grocery ledger
    food-plan.ts              # the Thursday suggestion, and filling the basket with it (ADR 0030)
    food-desk.ts              # /food and choices from the plan, answered without a model (ADR 0030)
    site-recipes.ts           # a recipe of another site with the products of nemlig.com (ADR 0030)
    food-shopping.ts          # the price alert and the Sunday food message (ADR 0026)
    scheduler.ts              # cron scheduling + dependency resolution
    delivery-handler.ts       # Resumable completion-effect execution
    worker.ts                 # BullMQ workers + activity/outbox/dead-letter wiring
    worker-activity.ts        # chat + scheduled processors: activity record before effects
    worker-lifecycle.ts       # start/stop supervision of all workers
    chat-handler.ts           # ChatJob → agent result + final delivery plan
    scheduled-handler.ts      # ScheduledJob → agent result for durable commit
    reminder-handler.ts       # ReminderJob / RecurringReminderJob → telegram
    research-handler.ts       # ResearchJob → research state machine
    research-states.ts        # research deps + state machine driver
    podcast-handler.ts        # PodcastJob → NotebookLM → telegram
docs/
  multi-turn-sessions.md      # session resume flow
scripts/                      # ad-hoc tooling: garmin, calendar
workspace/                    # personality.md + skills/*.yaml (tracked subdir)
```

---

## Conventions

- **Push** in this repo means the parent `~/dev/claude-plugins/reclaw/` repo, not the workspace subdirectory.
- Run vitest from the repo root (`bun run test`). Most tests use injected fakes; Redis/BullMQ integration tests start an isolated local `redis-server` to verify ingress deduplication, lifecycle gating, persisted activity reuse, and stable outbox delivery. No external network services are used.
- Anything that changes the queue layout, Redis keys, or scheduler semantics should also update the corresponding section in this README and the long-term docs at `~/dev/notes/remotevault/reclaw/`.
