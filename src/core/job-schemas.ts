import { z } from 'zod';
import type { ResearchJobData } from './research-types.js';
import { makeStoredUpload } from './stored-upload.js';
import {
  AGENT_BACKEND_NAMES,
  type ChatJob,
  MAX_REPLY_CONTEXT_CHARS,
  type PodcastJob,
  type RecurringReminderJob,
  type RecurringSchedule,
  type ReminderJob,
  type Result,
  type ScheduledJob,
  assertNever,
  err,
  makeAgentSessionId,
  makeChatJob,
  makeConversationGeneration,
  makeConversationRevision,
  makeJobId,
  makePodcastJob,
  makeRecurringReminderJob,
  makeRecurringSchedule,
  makeReminderJob,
  makeScheduledJob,
  makeSkillId,
  makeTelegramUserId,
  ok,
} from './types.js';

// ─── Zod Schemas ─────────────────────────────────────────────────────────────
// Parse durable Redis values as primitives first. Domain constructors below are
// the single source of truth for brands and aggregate invariants.

const replyAuthor = z.enum(['assistant', 'user', 'other']);
const ReplyContextSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('text'),
    messageId: z.number().int().positive().safe(),
    author: replyAuthor,
    text: z.string().min(1).max(MAX_REPLY_CONTEXT_CHARS),
    truncated: z.boolean(),
  }),
  z.object({
    kind: z.literal('non-text'),
    messageId: z.number().int().positive().safe(),
    author: replyAuthor,
  }),
]);

const StoredUploadSchema = z.object({
  path: z.string().min(1),
  displayName: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(255).nullable(),
  sizeBytes: z.number().int().positive().safe(),
});

const ChatJobSchema = z.object({
  kind: z.literal('chat'),
  id: z.string().min(1),
  userId: z.number().int().positive(),
  text: z.string(),
  chatId: z.number().int(),
  receivedAt: z.string().min(1),
  conversation: z.object({
    generation: z.number().int().nonnegative(),
    revision: z.number().int().nonnegative(),
    backend: z.enum(AGENT_BACKEND_NAMES),
    sessionId: z.string().min(1).nullable(),
  }),
  replyContext: ReplyContextSchema.optional(),
  imagePaths: z.array(z.string().min(1)).readonly().optional(),
  documentPaths: z.array(z.string().min(1)).readonly().optional(),
  storedUploads: z.array(StoredUploadSchema).readonly().optional(),
});

const ScheduledJobSchema = z.object({
  kind: z.literal('scheduled'),
  id: z.string().min(1),
  skillId: z.string().min(1),
  triggeredAt: z.string().min(1),
  validUntil: z.string().min(1),
  // Defaulted rather than required so jobs already persisted in Redis from
  // before this field existed still parse. Treating them as cron-fired is
  // correct: manual runs are enqueued and consumed within seconds, so none
  // can be sitting in the queue across this deploy.
  trigger: z.enum(['cron', 'manual']).default('cron'),
});

const ReminderJobSchema = z.object({
  kind: z.literal('reminder'),
  id: z.string().min(1),
  chatId: z.number().int(),
  text: z.string().min(1),
  createdAt: z.string().min(1),
  delayMs: z.number().int().positive(),
});

const RecurringReminderJobSchema = z.object({
  kind: z.literal('recurring-reminder'),
  id: z.string().min(1),
  chatId: z.number().int(),
  text: z.string().min(1),
  createdAt: z.string().min(1),
  intervalMs: z.number().int(),
  cronPattern: z.string().optional(),
  cronDescription: z.string().optional(),
  schedulerId: z.string().min(1),
});

const PodcastJobSchema = z.object({
  kind: z.literal('podcast'),
  id: z.string().min(1),
  chatId: z.number().int(),
  notePath: z.string().min(1),
  audioFormat: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]),
  audioLength: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  enqueuedAt: z.string().min(1),
});

// Research jobs have deeply nested state/context — validate top-level shape only.
// The research pipeline validates its own invariants.
const ResearchJobDataSchema = z
  .object({
    prompt: z.string().min(1),
    sourceHints: z.array(z.string()),
    chatId: z.number().int(),
    state: z.object({}).passthrough(),
    context: z.object({}).passthrough(),
  })
  .passthrough();

// ─── Parsers ─────────────────────────────────────────────────────────────────

function withJobError<T>(kind: string, result: Result<T, string>): Result<T, string> {
  return result.ok ? result : err(`Invalid ${kind} job: ${result.error}`);
}

export function parseChatJob(data: unknown): Result<ChatJob, string> {
  const parsed = ChatJobSchema.safeParse(data);
  if (!parsed.success) return err(`Invalid chat job: ${parsed.error.message}`);

  const id = makeJobId(parsed.data.id);
  if (!id.ok) return withJobError('chat', id);
  const userId = makeTelegramUserId(parsed.data.userId);
  if (!userId.ok) return withJobError('chat', userId);
  const generation = makeConversationGeneration(parsed.data.conversation.generation);
  if (!generation.ok) return withJobError('chat', generation);
  const revision = makeConversationRevision(parsed.data.conversation.revision);
  if (!revision.ok) return withJobError('chat', revision);
  const sessionId =
    parsed.data.conversation.sessionId === null
      ? ok(null)
      : makeAgentSessionId(parsed.data.conversation.sessionId);
  if (!sessionId.ok) return withJobError('chat', sessionId);
  const storedUploads = parsed.data.storedUploads?.map(makeStoredUpload);
  const invalidStoredUpload = storedUploads?.find((upload) => !upload.ok);
  if (invalidStoredUpload !== undefined && !invalidStoredUpload.ok) {
    return err(`Invalid chat job: ${invalidStoredUpload.error}`);
  }

  return withJobError(
    'chat',
    makeChatJob({
      id: id.value,
      userId: userId.value,
      text: parsed.data.text,
      chatId: parsed.data.chatId,
      receivedAt: parsed.data.receivedAt,
      conversation: {
        generation: generation.value,
        revision: revision.value,
        backend: parsed.data.conversation.backend,
        sessionId: sessionId.value,
      },
      ...(parsed.data.replyContext !== undefined ? { replyContext: parsed.data.replyContext } : {}),
      ...(parsed.data.imagePaths !== undefined ? { imagePaths: parsed.data.imagePaths } : {}),
      ...(parsed.data.documentPaths !== undefined
        ? { documentPaths: parsed.data.documentPaths }
        : {}),
      ...(storedUploads !== undefined
        ? { storedUploads: storedUploads.flatMap((upload) => (upload.ok ? [upload.value] : [])) }
        : {}),
    }),
  );
}

export function parseScheduledJob(data: unknown): Result<ScheduledJob, string> {
  const parsed = ScheduledJobSchema.safeParse(data);
  if (!parsed.success) return err(`Invalid scheduled job: ${parsed.error.message}`);
  const id = makeJobId(parsed.data.id);
  if (!id.ok) return withJobError('scheduled', id);
  const parsedSkillId = makeSkillId(parsed.data.skillId);
  if (!parsedSkillId.ok) return withJobError('scheduled', parsedSkillId);
  return withJobError(
    'scheduled',
    makeScheduledJob({
      id: id.value,
      skillId: parsedSkillId.value,
      triggeredAt: parsed.data.triggeredAt,
      validUntil: parsed.data.validUntil,
      trigger: parsed.data.trigger,
    }),
  );
}

export function parseReminderJob(data: unknown): Result<ReminderJob, string> {
  const parsed = ReminderJobSchema.safeParse(data);
  if (!parsed.success) return err(`Invalid reminder job: ${parsed.error.message}`);
  const id = makeJobId(parsed.data.id);
  if (!id.ok) return withJobError('reminder', id);
  return withJobError('reminder', makeReminderJob({ ...parsed.data, id: id.value }));
}

/**
 * A recurring reminder as BullMQ persists it: the job scheduler's template data
 * in Redis, which live reminders keep firing from. This shape is frozen — a
 * cron reminder carries `intervalMs: 0` beside its pattern and description.
 */
export type RecurringReminderJobWire = z.infer<typeof RecurringReminderJobSchema>;

type RecurringScheduleWire = Pick<
  RecurringReminderJobWire,
  'intervalMs' | 'cronPattern' | 'cronDescription'
>;

/**
 * The wire's schedule fields as a schedule that can fire: exactly one of a cron pattern or a
 * positive interval, then the schedule constructor's checks and defaults.
 */
function parseRecurringScheduleWire(
  wire: RecurringScheduleWire,
): Result<RecurringSchedule, string> {
  const cronPattern = wire.cronPattern ?? '';
  const hasCron = cronPattern.length > 0;
  const hasInterval = wire.intervalMs > 0;

  if (hasCron === hasInterval) {
    return err(
      hasCron
        ? 'Cannot specify both intervalMs and cronPattern for a recurring reminder.'
        : 'Either intervalMs or cronPattern must be provided.',
    );
  }
  return makeRecurringSchedule(
    hasCron
      ? { kind: 'cron', cronPattern, cronDescription: wire.cronDescription }
      : { kind: 'interval', intervalMs: wire.intervalMs },
  );
}

export function parseRecurringReminderJob(data: unknown): Result<RecurringReminderJob, string> {
  const parsed = RecurringReminderJobSchema.safeParse(data);
  if (!parsed.success) return err(`Invalid recurring reminder job: ${parsed.error.message}`);
  const id = makeJobId(parsed.data.id);
  if (!id.ok) return withJobError('recurring reminder', id);
  const schedule = parseRecurringScheduleWire(parsed.data);
  if (!schedule.ok) return withJobError('recurring reminder', schedule);
  return withJobError(
    'recurring reminder',
    makeRecurringReminderJob({
      id: id.value,
      chatId: parsed.data.chatId,
      text: parsed.data.text,
      createdAt: parsed.data.createdAt,
      schedule: schedule.value,
      schedulerId: parsed.data.schedulerId,
    }),
  );
}

/** The persisted form of a recurring reminder, field for field as producers have always written it. */
export function recurringReminderJobToWire(job: RecurringReminderJob): RecurringReminderJobWire {
  return {
    kind: job.kind,
    id: job.id,
    chatId: job.chatId,
    text: job.text,
    createdAt: job.createdAt,
    ...recurringScheduleToWire(job.schedule),
    schedulerId: job.schedulerId,
  };
}

function recurringScheduleToWire(schedule: RecurringSchedule): RecurringScheduleWire {
  switch (schedule.kind) {
    case 'interval':
      return { intervalMs: schedule.intervalMs };
    case 'cron':
      return {
        intervalMs: 0,
        cronPattern: schedule.cronPattern,
        cronDescription: schedule.cronDescription,
      };
    default:
      return assertNever(schedule);
  }
}

export function parseResearchJobData(data: unknown): Result<ResearchJobData, string> {
  const result = ResearchJobDataSchema.safeParse(data);
  if (!result.success) return err(`Invalid research job: ${result.error.message}`);
  // state/context use .passthrough() — Zod can't model the nested discriminated unions,
  // so the double cast remains until those schemas are fully typed.
  return ok(result.data as unknown as ResearchJobData);
}

export function parsePodcastJob(data: unknown): Result<PodcastJob, string> {
  const parsed = PodcastJobSchema.safeParse(data);
  if (!parsed.success) return err(`Invalid podcast job: ${parsed.error.message}`);
  const id = makeJobId(parsed.data.id);
  if (!id.ok) return withJobError('podcast', id);
  return withJobError('podcast', makePodcastJob({ ...parsed.data, id: id.value }));
}
