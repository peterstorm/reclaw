import { parseExpression } from 'cron-parser';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { SKILL_ENVIRONMENT_VARIABLES } from './agent-environment.js';
import { runsSandboxed } from './agent-sandbox.js';
import { primaryTarget } from './backend-fallback.js';
import { parseFileGrants } from './file-grants.js';
import {
  type AgentTarget,
  type FallbackChain,
  makeAgentTarget,
  makeFallbackChain,
  sameTarget,
} from './model-selection.js';
import {
  AGENT_BACKEND_NAMES,
  type AgentBackendName,
  HOST_INPUT_NAMES,
  type Result,
  type SkillAgent,
  type SkillConfig,
  type SkillPermissions,
  err,
  makeSkillId,
  ok,
} from './types.js';

// ─── Zod Schema ───────────────────────────────────────────────────────────────

// `pi` or `{ backend: claude, model: sonnet }`; a Pi model may carry `provider/<model>`.
const FallbackTargetSchema = z.union([
  z.enum(AGENT_BACKEND_NAMES).transform((backend) => ({ backend, model: undefined })),
  z.object({ backend: z.enum(AGENT_BACKEND_NAMES), model: z.string().optional() }).strict(),
]);
type RawFallbackTarget = z.output<typeof FallbackTargetSchema>;

const SkillConfigSchema = z
  .object({
    // Optional. The authoritative id is derived from the filename; an embedded `id` is only
    // permitted if it MATCHES (validated in parseSkillConfig). This stops a renamed file from
    // silently carrying a stale id that prompt cross-references would then lie about.
    id: z.string().min(1).optional(),
    name: z.string().min(1, 'name must not be empty'),
    schedule: z
      .string()
      .nullable()
      .default(null)
      .refine(
        (v) => {
          if (v === null) return true;
          try {
            parseExpression(v);
            return true;
          } catch {
            // unread-failure: the refinement's own message reports the bad expression.
            return false;
          }
        },
        { message: 'schedule must be a valid cron expression' },
      ),
    promptTemplate: z.string().min(1, 'promptTemplate must not be empty').optional(),
    // An in-process script skill: the file name of a TypeScript module in the skills
    // directory. A single safe filename — no directories, no traversal (the loader
    // joins it onto skillsDir verbatim).
    script: z
      .string()
      .regex(
        /^[A-Za-z0-9][A-Za-z0-9._-]*\.ts$/,
        'script must be a .ts filename in the skills directory',
      )
      .optional(),
    permissionProfile: z.enum(['chat', 'scheduled', 'web-reader']),
    // Only for web-reader: what its sandbox contains. See core/file-grants.ts.
    files: z
      .object({
        read: z.array(z.string()).default([]),
        write: z.array(z.string()).default([]),
      })
      .strict()
      .optional(),
    // Not for web-reader: the skill's commands need the host. See SkillPermissions.
    hostAccess: z.boolean().default(false),
    // Host data the scheduled handler fetches before the run (see infra/host-inputs.ts).
    hostInputs: z.array(z.enum(HOST_INPUT_NAMES)).default([]),
    validityWindowMinutes: z.number().int().positive().default(30),
    // Optional with NO default: an absent timeout must fall through to the scheduled handler's
    // SCHEDULED_TIMEOUT_MS default (20 min), not a hard 120s. A schema default here would mask
    // that fallback (scheduled-handler: `skill.timeout ? skill.timeout * 1000 : scheduledTimeoutMs`),
    // silently capping every skill that omits the field at 2 minutes.
    timeout: z.number().int().positive().optional(),
    backend: z.enum(AGENT_BACKEND_NAMES).optional(),
    model: z.string().optional(),
    // One target, or a list tried in order: `fallback: [{ backend: claude, model: sonnet }, pi]`
    fallback: z
      .union([
        FallbackTargetSchema.transform((target) => [target]),
        z.array(FallbackTargetSchema).min(1),
      ])
      .optional(),
    environment: z.array(z.enum(SKILL_ENVIRONMENT_VARIABLES)).default([]),
    dependsOn: z.string().min(1).nullable().default(null),
  })
  .refine((data) => !(data.dependsOn !== null && data.schedule !== null), {
    message: 'A skill with dependsOn must not have its own schedule',
    path: ['dependsOn'],
  });

// ─── Parsers (pure) ───────────────────────────────────────────────────────────

const MODEL_NEEDS_EXPLICIT_BACKEND =
  'requires "backend: claude" or "backend: pi" — agy has one service-wide model (RECLAW_AGY_MODEL), and a model without an explicit backend would follow whatever AGENT_BACKEND is';

function parseAgentTarget(
  backend: AgentBackendName,
  model: string | undefined,
): Result<AgentTarget, string> {
  const target = makeAgentTarget(backend, model);
  if (target.ok) return target;
  return err(
    `model: ${target.error.kind === 'model-needs-claude-or-pi' ? MODEL_NEEDS_EXPLICIT_BACKEND : target.error.detail}`,
  );
}

function parseSkillAgent(
  backend: AgentBackendName | undefined,
  model: string | undefined,
): Result<SkillAgent, string> {
  if (backend !== undefined) return parseAgentTarget(backend, model);
  return model === undefined ? ok({}) : err(`model: ${MODEL_NEEDS_EXPLICIT_BACKEND}`);
}

/** `named` is every target the skill names: its own, if any, and its fallbacks. */
function parsePermissions(
  { permissionProfile: profile, files, hostAccess, hostInputs }: z.output<typeof SkillConfigSchema>,
  named: readonly SkillAgent[],
): Result<SkillPermissions, string> {
  if (profile !== 'web-reader') {
    const uniqueInputs = [...new Set(hostInputs)];
    return files === undefined
      ? ok({
          permissionProfile: profile,
          ...(hostAccess ? { hostAccess } : {}),
          ...(uniqueInputs.length > 0 ? { hostInputs: uniqueInputs } : {}),
        })
      : err('files: only a web-reader skill is sandboxed and takes file grants');
  }
  if (hostAccess) {
    return err('hostAccess: a web-reader skill reads what strangers wrote, and stays sandboxed');
  }
  if (hostInputs.length > 0) {
    return err(
      'hostInputs: a web-reader skill reads what strangers wrote, and takes no host inputs',
    );
  }
  // Such a target would fail on every run.
  const unsandboxable = named
    .flatMap(({ backend }) => backend ?? [])
    .find((backend) => !runsSandboxed(backend));
  if (unsandboxable !== undefined) {
    return err(
      `a web-reader skill cannot run on ${unsandboxable}, which does not work inside its sandbox`,
    );
  }
  const grants = parseFileGrants(files ?? { read: [], write: [] });
  return grants.ok ? ok({ permissionProfile: profile, files: grants.value }) : grants;
}

/**
 * The skill body: exactly one of a prompt template (agent-subprocess run) or a
 * script file name (in-process run).
 */
/** A script skill runs in-process, so what only an agent run can have is refused for it. */
function parseSkillBody(
  data: z.output<typeof SkillConfigSchema>,
): Result<{ readonly promptTemplate: string } | { readonly script: string }, string> {
  const { promptTemplate, script } = data;
  if (promptTemplate !== undefined && script === undefined)
    return parsePromptTemplate(promptTemplate);
  if (script === undefined || promptTemplate !== undefined) {
    return err('body: set exactly one of promptTemplate or script');
  }
  if (data.backend !== undefined || data.model !== undefined || data.fallback !== undefined) {
    return err('a script skill runs in-process and takes no backend, model or fallback');
  }
  if (data.hostAccess) {
    return err(
      'a script skill runs in-process, which is on the host already, and takes no hostAccess',
    );
  }
  if (data.hostInputs.length > 0) {
    return err(
      'a script skill runs in-process, which is on the host already, and takes no hostInputs',
    );
  }
  if (data.permissionProfile === 'web-reader') {
    return err("a script skill runs in-process, where web-reader's sandbox does not apply");
  }
  return ok({ script });
}

/**
 * A prompt template, refused if it still names `{{personality}}`. The
 * personality is the run's system prompt, and buildPrompt leaves unknown
 * variables verbatim, so an old template would otherwise send the literal
 * placeholder to the agent with nothing to say why.
 */
function parsePromptTemplate(
  promptTemplate: string,
): Result<{ readonly promptTemplate: string }, string> {
  return promptTemplate.includes('{{personality}}')
    ? err(
        "promptTemplate: remove {{personality}} — the personality is sent as every run's system prompt, not interpolated into the template",
      )
    : ok({ promptTemplate });
}

function parseFallback(
  primary: SkillAgent,
  raw: readonly RawFallbackTarget[] | undefined,
): Result<FallbackChain | undefined, string> {
  if (raw === undefined) return ok(undefined);
  const targets: AgentTarget[] = [];
  for (const entry of raw) {
    const target = parseFallbackTarget(primary, entry);
    if (!target.ok) return target;
    targets.push(target.value);
  }
  const chain = makeFallbackChain(targets);
  return chain.ok ? chain : err(`fallback: ${chain.error}`);
}

/** One entry of the chain. An entry equal to an explicit primary could never run. */
function parseFallbackTarget(
  primary: SkillAgent,
  { backend, model }: RawFallbackTarget,
): Result<AgentTarget, string> {
  const target = parseAgentTarget(backend, model);
  if (!target.ok) return err(`fallback.${target.error}`);
  return primary.backend !== undefined &&
    sameTarget(primaryTarget(primary, primary.backend), target.value)
    ? err("fallback: names the skill's own backend and model")
    : target;
}

/**
 * Parse a YAML skill config file. Returns a Result<SkillConfig, string>.
 * The SkillId is derived from the filePath basename (without extension).
 */
export function parseSkillConfig(
  yamlContent: string,
  filePath: string,
): Result<SkillConfig, string> {
  // Derive skill id from filename
  const basename = filePath.split('/').pop() ?? filePath;
  const idStr = basename.replace(/\.ya?ml$/i, '');
  const idResult = makeSkillId(idStr);
  if (!idResult.ok) {
    return err(`Invalid skill id derived from path "${filePath}": ${idResult.error}`);
  }

  const raw = parseYamlObject(yamlContent, filePath);
  if (!raw.ok) return raw;

  // Validate with Zod
  const result = SkillConfigSchema.safeParse(raw.value);
  if (!result.success) {
    const msg = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    return err(`Skill config validation failed in "${filePath}": ${msg}`);
  }

  // If an explicit id is present, it must match the filename-derived id.
  if (result.data.id !== undefined && result.data.id !== idStr) {
    return err(
      `Skill config in "${filePath}" has id "${result.data.id}" but the filename derives "${idStr}". Remove the id field (the filename is authoritative) or rename the file to match.`,
    );
  }

  const dependsOn = parseDependsOn(result.data.dependsOn, idStr, filePath);
  if (!dependsOn.ok) return dependsOn;
  return assembleSkillConfig(idResult.value, dependsOn.value, result.data, filePath);
}

function parseYamlObject(yamlContent: string, filePath: string): Result<object, string> {
  let raw: unknown;
  try {
    raw = parseYaml(yamlContent);
  } catch (e) {
    return err(`YAML parse error in "${filePath}": ${e instanceof Error ? e.message : String(e)}`);
  }
  if (raw === null || typeof raw !== 'object') {
    return err(`Skill config in "${filePath}" must be a YAML object, got ${typeof raw}`);
  }
  return ok(raw);
}

/** The skill this one runs after, if any: a valid id other than its own. */
function parseDependsOn(
  dependsOn: string | null,
  idStr: string,
  filePath: string,
): Result<SkillConfig['dependsOn'], string> {
  if (dependsOn === null) return ok(null);
  if (dependsOn === idStr) {
    return err(`Skill "${filePath}" cannot depend on itself`);
  }
  const depResult = makeSkillId(dependsOn);
  if (!depResult.ok) {
    return err(`dependsOn in "${filePath}" is invalid: ${depResult.error}`);
  }
  return ok(depResult.value);
}

function assembleSkillConfig(
  id: SkillConfig['id'],
  dependsOnId: SkillConfig['dependsOn'],
  data: z.output<typeof SkillConfigSchema>,
  filePath: string,
): Result<SkillConfig, string> {
  const agent = parseSkillAgent(data.backend, data.model);
  if (!agent.ok) {
    return err(`Skill config validation failed in "${filePath}": ${agent.error}`);
  }
  const fallback = parseFallback(agent.value, data.fallback);
  if (!fallback.ok) {
    return err(`Skill config validation failed in "${filePath}": ${fallback.error}`);
  }
  const permissions = parsePermissions(data, [agent.value, ...(fallback.value ?? [])]);
  if (!permissions.ok) {
    return err(`Skill config validation failed in "${filePath}": ${permissions.error}`);
  }
  const body = parseSkillBody(data);
  if (!body.ok) {
    return err(`Skill config validation failed in "${filePath}": ${body.error}`);
  }
  const shared = {
    ...agent.value,
    ...(fallback.value !== undefined ? { fallback: fallback.value } : {}),
    id,
    name: data.name,
    schedule: data.schedule,
    validityWindowMinutes: data.validityWindowMinutes,
    // Only set timeout when explicitly provided — exactOptionalPropertyTypes forbids an
    // explicit `undefined`, and an absent key is exactly what signals "inherit the default".
    ...(data.timeout !== undefined ? { timeout: data.timeout } : {}),
    environment: data.environment,
    dependsOn: dependsOnId,
  };
  if ('script' in body.value) {
    // parseSkillBody already rejected web-reader for script skills.
    if (permissions.value.permissionProfile === 'web-reader') {
      return err(
        `Skill config validation failed in "${filePath}": a script skill cannot use web-reader`,
      );
    }
    return ok({
      ...shared,
      permissionProfile: permissions.value.permissionProfile,
      script: body.value.script,
    } satisfies SkillConfig);
  }
  return ok({
    ...shared,
    ...permissions.value,
    promptTemplate: body.value.promptTemplate,
  } satisfies SkillConfig);
}

/**
 * Parse an array of file entries (path + content). Returns valid configs and
 * error strings for malformed files. Never throws. Satisfies FR-054.
 */
export function parseSkillDirectory(files: ReadonlyArray<{ path: string; content: string }>): {
  valid: readonly SkillConfig[];
  errors: readonly string[];
} {
  const valid: SkillConfig[] = [];
  const errors: string[] = [];

  for (const file of files) {
    const result = parseSkillConfig(file.content, file.path);
    if (result.ok) {
      valid.push(result.value);
    } else {
      errors.push(result.error);
    }
  }

  return { valid, errors };
}
