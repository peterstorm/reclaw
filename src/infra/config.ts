import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  NO_CONTAINMENT,
  agentContainmentSchema,
  rawAgentContainment,
} from '../core/agent-containment.js';
import { fugueAccessSchema } from '../core/fugue-review.js';
import {
  type AgentTarget,
  type FallbackChain,
  makeAgentTarget,
  makeClaudeModel,
  makeFallbackChain,
} from '../core/model-selection.js';
import { AGENT_BACKEND_NAMES, type Result, err, ok } from '../core/types.js';

// ─── Schema ───────────────────────────────────────────────────────────────────

/** RECLAW_CLAUDE_MODEL: the model of every Claude run that names none of its own. */
const claudeModelSchema = z.string().transform((raw, ctx) => {
  const model = makeClaudeModel(raw);
  if (model.ok) return model.value;
  ctx.addIssue({ code: z.ZodIssueCode.custom, message: model.error });
  return z.NEVER;
});

/** RECLAW_AGY_MODEL, e.g. `gemini-helium-high` (an agy id includes the effort). Never a flag. */
const agyModelSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9.-]*$/i, 'expected an id that `agy models` lists');

/**
 * The targets a chat turn reruns on, in order, when its conversation's own target cannot
 * serve. Empty means chat has no fallback. A chain only on the primary backend is legal
 * (the startup log says it is inert), so flipping AGENT_BACKEND alone never fails boot.
 */
const chatFallbackSchema = z
  .array(
    z
      .object({ backend: z.enum(AGENT_BACKEND_NAMES), model: z.string().min(1).optional() })
      .strict(),
  )
  .transform((entries, ctx): FallbackChain => {
    const reject = (message: string): never => {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message });
      return z.NEVER;
    };
    const targets: AgentTarget[] = [];
    for (const { backend, model } of entries) {
      const target = makeAgentTarget(backend, model);
      if (!target.ok) {
        return reject(
          target.error.kind === 'model-needs-claude-or-pi'
            ? 'a chat fallback model requires the claude or pi backend — agy uses RECLAW_AGY_MODEL'
            : target.error.detail,
        );
      }
      targets.push(target.value);
    }
    const chain = makeFallbackChain(targets);
    return chain.ok ? chain.value : reject(chain.error);
  });

export const AppConfigSchema = z.object({
  telegramToken: z.string().min(1),
  authorizedUserIds: z.array(z.number().int().positive()).min(1),
  redisHost: z.string().default('localhost'),
  redisPort: z.number().int().min(1).max(65535).default(6379),
  workspacePath: z.string().default('/workspace'),
  skillsDir: z.string().default('/workspace/skills'),
  // Directory holding the repo's helper scripts (fetch-feeds, commute-weather, …),
  // exposed to skill templates as {{scriptsDir}} so they don't hardcode a checkout
  // path. Unset in env → resolved from the running module's location (see main.ts).
  scriptsDir: z.string().optional(),
  personalityPath: z.string().default('/workspace/personality.md'),
  chatTimeoutMs: z.number().int().positive().default(3_600_000), // 1 hour
  scheduledTimeoutMs: z.number().int().positive().default(1_200_000), // 20 minutes
  geminiApiKey: z.string().optional(),
  notebooklmAuthToken: z.string().optional(),
  notebooklmCookies: z.string().optional(),
  googleEmail: z.string().email().optional(),
  googlePassword: z.string().optional(),
  // The OAuth app /mail logs in to Gmail with; /mail is off without it.
  gmailClient: z.object({ clientId: z.string(), clientSecret: z.string() }).optional(),
  // The Fugue host whose reviews are shown in the chat (ADR 0027); none are without it.
  fugue: fugueAccessSchema.optional(),
  // Whether the chat hears of an agent in tmux that asks something or is done (ADR 0036).
  tmuxNotices: z.enum(['on', 'off']).default('on'),
  obsidianVaultPath: z.string().optional(),
  // Location for skills that fetch weather, sun times, etc. Defaults to
  // Copenhagen so existing behavior is preserved when env vars are unset.
  latitude: z.number().min(-90).max(90).default(55.665),
  longitude: z.number().min(-180).max(180).default(12.57),
  timezone: z.string().default('Europe/Copenhagen'),
  locationName: z.string().default('Copenhagen'),
  agentBackend: z.enum(AGENT_BACKEND_NAMES).default('claude'),
  claudeModel: claudeModelSchema.optional(),
  piProvider: z.string().min(1).optional(),
  piModel: z.string().min(1).optional(),
  piScheduledModel: z.string().min(1).optional(),
  agyModel: agyModelSchema.optional(),
  // Skill directories an agy run can use. Claude and Pi find the installed ones themselves.
  agySkills: z.array(z.string().startsWith('/', 'each path must be absolute')).default([]),
  chatFallback: chatFallbackSchema.default([]),
  // Where each agent run's process tree lives (RECLAW_AGENT_CONTAINMENT and
  // friends). `systemd-scope` in production; see core/agent-containment.ts.
  agentContainment: agentContainmentSchema.default(NO_CONTAINMENT),
});

export type AppConfig = z.infer<typeof AppConfigSchema>;

// ─── Env parsing (pure) ───────────────────────────────────────────────────────

/**
 * Parse a numeric env var. Returns the integer value, undefined if not set,
 * or pushes an error message to `errors` if set but not a valid integer.
 */
function parseNumericEnv(
  key: string,
  raw: string | undefined,
  errors: string[],
): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  const n = Number(raw);
  if (Number.isNaN(n) || !Number.isInteger(n)) {
    errors.push(`${key}: must be a valid integer, got "${raw}"`);
    return undefined;
  }
  return n;
}

/**
 * Parse a float env var. Returns the value, undefined if not set, or pushes
 * an error if set but unparseable.
 */
function parseFloatEnv(key: string, raw: string | undefined, errors: string[]): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  const n = Number(raw);
  if (Number.isNaN(n)) {
    errors.push(`${key}: must be a valid number, got "${raw}"`);
    return undefined;
  }
  return n;
}

/** Parse a trimmed optional string env var. Blank or whitespace-only means unset. */
function parseOptionalString(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Parse a comma-separated list of positive integer IDs from an env var.
 * Returns the array of numbers, or pushes errors for any invalid entries.
 */
function parseCommaSeparatedIds(
  key: string,
  raw: string | undefined,
  errors: string[],
): number[] | undefined {
  if (raw === undefined || raw === '') return undefined;
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
  const ids: number[] = [];
  for (const part of parts) {
    const n = Number(part);
    if (Number.isNaN(n) || !Number.isInteger(n) || n <= 0) {
      errors.push(`${key}: each entry must be a positive integer, got "${part}"`);
      return undefined;
    }
    ids.push(n);
  }
  return ids.length > 0 ? ids : undefined;
}

/** Two variables that only work together: both values, or none. One without the other is an error. */
function parsePair(
  env: Record<string, string | undefined>,
  firstKey: string,
  secondKey: string,
  errors: string[],
): readonly [string, string] | undefined {
  const first = parseOptionalString(env[firstKey]);
  const second = parseOptionalString(env[secondKey]);
  if (first !== undefined && second !== undefined) return [first, second];
  if (first !== undefined || second !== undefined) {
    errors.push(`${firstKey} and ${secondKey}: set both or neither`);
  }
  return undefined;
}

/** The Gmail OAuth client, when both of its variables are set. */
function rawGmailClient(
  env: Record<string, string | undefined>,
  errors: string[],
): Readonly<{ clientId: string; clientSecret: string }> | undefined {
  const pair = parsePair(env, 'GMAIL_CLIENT_ID', 'GMAIL_CLIENT_SECRET', errors);
  return pair && { clientId: pair[0], clientSecret: pair[1] };
}

/** The Fugue host and the team token for it, when both variables are set. */
function rawFugue(
  env: Record<string, string | undefined>,
  errors: string[],
): Readonly<{ url: string; token: string }> | undefined {
  const pair = parsePair(env, 'FUGUE_URL', 'FUGUE_TOKEN', errors);
  return pair && { url: pair[0], token: pair[1] };
}

type RawChatTarget = Readonly<{ backend: string | undefined; model?: string }>;

/**
 * The unparsed chat fallback handed to the schema: RECLAW_CHAT_FALLBACK, a comma-separated
 * list of `backend` or `backend:model` (Pi accepts `model` or `provider/model`), or the older
 * one-target pair RECLAW_CHAT_FALLBACK_BACKEND + RECLAW_CHAT_FALLBACK_MODEL. A model without a
 * backend still reaches the schema and is rejected there.
 */
function rawChatFallback(
  env: Record<string, string | undefined>,
  errors: string[],
): readonly RawChatTarget[] | undefined {
  const list = parseOptionalString(env.RECLAW_CHAT_FALLBACK);
  const backend = parseOptionalString(env.RECLAW_CHAT_FALLBACK_BACKEND);
  const model = parseOptionalString(env.RECLAW_CHAT_FALLBACK_MODEL);
  const hasPair = backend !== undefined || model !== undefined;
  if (list !== undefined && hasPair) {
    errors.push(
      'RECLAW_CHAT_FALLBACK: replaces RECLAW_CHAT_FALLBACK_BACKEND and RECLAW_CHAT_FALLBACK_MODEL; unset those',
    );
    return undefined;
  }
  if (list !== undefined) return list.split(',').map(rawChatTarget);
  return hasPair ? [{ backend, ...(model !== undefined ? { model } : {}) }] : undefined;
}

/** `claude:sonnet` or `pi:desktop-vllm/model:max` → backend and model, split at the first colon. */
function rawChatTarget(entry: string): RawChatTarget {
  const [backend = '', ...model] = entry.trim().split(':');
  return { backend, ...(model.length > 0 ? { model: model.join(':') } : {}) };
}

export function parseEnvToRaw(env: Record<string, string | undefined>): {
  raw: Record<string, unknown>;
  errors: string[];
} {
  const errors: string[] = [];
  const raw: Record<string, unknown> = {
    telegramToken: env.TELEGRAM_TOKEN,
    authorizedUserIds: parseCommaSeparatedIds(
      'AUTHORIZED_USER_IDS',
      env.AUTHORIZED_USER_IDS,
      errors,
    ),
    redisHost: env.REDIS_HOST,
    redisPort: parseNumericEnv('REDIS_PORT', env.REDIS_PORT, errors),
    workspacePath: env.WORKSPACE_PATH,
    skillsDir: env.SKILLS_DIR,
    scriptsDir: parseOptionalString(env.SCRIPTS_DIR),
    personalityPath: env.PERSONALITY_PATH,
    chatTimeoutMs: parseNumericEnv('CHAT_TIMEOUT_MS', env.CHAT_TIMEOUT_MS, errors),
    scheduledTimeoutMs: parseNumericEnv('SCHEDULED_TIMEOUT_MS', env.SCHEDULED_TIMEOUT_MS, errors),
    geminiApiKey: env.GEMINI_API_KEY,
    notebooklmAuthToken: env.NOTEBOOKLM_AUTH_TOKEN,
    notebooklmCookies: env.NOTEBOOKLM_COOKIES,
    googleEmail: env.GOOGLE_EMAIL,
    googlePassword: env.GOOGLE_PASSWORD,
    gmailClient: rawGmailClient(env, errors),
    fugue: rawFugue(env, errors),
    tmuxNotices: parseOptionalString(env.RECLAW_TMUX_NOTICES),
    obsidianVaultPath: env.OBSIDIAN_VAULT_PATH,
    latitude: parseFloatEnv('LATITUDE', env.LATITUDE, errors),
    longitude: parseFloatEnv('LONGITUDE', env.LONGITUDE, errors),
    timezone: env.TZ_NAME ?? env.TZ,
    locationName: env.LOCATION_NAME,
    agentBackend: env.AGENT_BACKEND || undefined,
    claudeModel: parseOptionalString(env.RECLAW_CLAUDE_MODEL),
    piProvider: parseOptionalString(env.RECLAW_PI_PROVIDER),
    piModel: parseOptionalString(env.RECLAW_PI_MODEL),
    piScheduledModel: parseOptionalString(env.RECLAW_PI_SCHEDULED_MODEL),
    agyModel: parseOptionalString(env.RECLAW_AGY_MODEL),
    agySkills: parseOptionalString(env.RECLAW_AGY_SKILLS)?.split(':'),
    chatFallback: rawChatFallback(env, errors),
    agentContainment: rawAgentContainment({
      mode: parseOptionalString(env.RECLAW_AGENT_CONTAINMENT),
      slice: parseOptionalString(env.RECLAW_AGENT_SLICE),
      bindsTo: parseOptionalString(env.RECLAW_AGENT_BINDS_TO),
      runtimeMaxSec: parseNumericEnv(
        'RECLAW_AGENT_RUNTIME_MAX_SEC',
        env.RECLAW_AGENT_RUNTIME_MAX_SEC,
        errors,
      ),
    }),
  };
  return { raw, errors };
}

// ─── Loader (imperative shell) ────────────────────────────────────────────────

export function loadConfig(
  env: Record<string, string | undefined> = process.env,
): Result<AppConfig, string> {
  const { raw, errors } = parseEnvToRaw(env);

  if (errors.length > 0) {
    return err(`Config validation failed: ${errors.join('; ')}`);
  }

  const parsed = AppConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    return err(`Config validation failed: ${msg}`);
  }
  return ok(parsed.data);
}

/**
 * Resolve the repo's scripts directory from this module's on-disk location
 * (`<repoRoot>/src/infra/config.ts` → `<repoRoot>/scripts`). Independent of the
 * process cwd, so it holds whether the service is started from the repo root or
 * elsewhere. Used as the default for `scriptsDir` when `SCRIPTS_DIR` is unset.
 */
export function resolveScriptsDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts');
}
