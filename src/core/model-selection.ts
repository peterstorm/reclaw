import { type AgentBackendName, type Result, assertNever, err, ok } from './types.js';

/** Which model an agent run uses. Pi takes both fields; Claude and agy only read `model`. */
export type AgentModelSelection = {
  readonly provider?: string;
  readonly model?: string;
};

/** A Pi provider id: the provider part of `provider/model` (e.g. `github-copilot`). */
export type PiProvider = string & { readonly __brand: 'PiProvider' };

/** A Pi model id, optionally ending in `:<thinking>` (e.g. `claude-sonnet-5.5:medium`). */
export type PiModel = string & { readonly __brand: 'PiModel' };

/**
 * A Claude CLI `--model` value: an alias (`sonnet`, `opus`, `haiku`, `opus[1m]`) or a full id
 * (`claude-sonnet-5-5`). The leading alphanumeric means it can never parse as a CLI flag.
 * Full ids are hyphenated: the Claude CLI refuses the dotted form (`claude-opus-5.5`, which is
 * how Copilot names the model for Pi).
 */
export type ClaudeModel = string & { readonly __brand: 'ClaudeModel' };

const CLAUDE_MODEL_PATTERN = /^[a-z0-9][a-z0-9.\-[\]]*$/i;

const DOTTED_CLAUDE_ID = /^claude-.*\./i;

export function makeClaudeModel(raw: string): Result<ClaudeModel, string> {
  if (DOTTED_CLAUDE_ID.test(raw)) {
    return err(`invalid Claude model "${raw}" — Claude ids use hyphens, not dots`);
  }
  return CLAUDE_MODEL_PATTERN.test(raw)
    ? ok(raw as ClaudeModel)
    : err(
        `invalid Claude model "${raw}" — expected an alias or id such as "sonnet" or "claude-sonnet-5-5"`,
      );
}

/** Claude with an optional pinned model. */
export type ClaudeTarget = { readonly backend: 'claude'; readonly model?: ClaudeModel };

/**
 * Pi with an optional pinned model (and provider). `provider/model[:thinking]` pins both;
 * a bare `<model>[:thinking]` keeps the service provider (RECLAW_PI_PROVIDER).
 */
export type PiTarget =
  | {
      readonly backend: 'pi';
      readonly provider?: undefined;
      readonly model?: undefined;
    }
  | {
      readonly backend: 'pi';
      readonly provider?: PiProvider;
      readonly model: PiModel;
    };

/** Agy has one service-wide model: RECLAW_AGY_MODEL. */
export type AgyTarget = { readonly backend: 'agy' };

/** A concrete agent to run a skill on. Claude and Pi can pin a model per target. */
export type AgentTarget = AgyTarget | PiTarget | ClaudeTarget;

/** Why a backend/model pair is not an AgentTarget. */
export type AgentTargetError =
  | { readonly kind: 'model-needs-claude-or-pi' }
  | { readonly kind: 'invalid-claude-model'; readonly detail: string }
  | { readonly kind: 'invalid-pi-model'; readonly detail: string };

const PI_PROVIDER_PATTERN = /^[a-z0-9][a-z0-9._-]*$/i;
const PI_MODEL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/i;
const PI_THINKING_PATTERN = /^[a-z][a-z0-9-]*$/i;

function parsePiTarget(raw: string): Result<PiTarget, AgentTargetError> {
  const slash = raw.indexOf('/');
  const provider = slash === -1 ? undefined : raw.slice(0, slash);
  const model = slash === -1 ? raw : raw.slice(slash + 1);
  if (provider !== undefined && !PI_PROVIDER_PATTERN.test(provider)) {
    return err({
      kind: 'invalid-pi-model',
      detail: `invalid Pi provider "${provider}" — expected a provider id such as "github-copilot" or "desktop-vllm"`,
    });
  }
  const colon = model.indexOf(':');
  const modelId = colon === -1 ? model : model.slice(0, colon);
  const thinking = colon === -1 ? undefined : model.slice(colon + 1);
  if (
    !PI_MODEL_ID_PATTERN.test(modelId) ||
    (thinking !== undefined && !PI_THINKING_PATTERN.test(thinking))
  ) {
    return err({
      kind: 'invalid-pi-model',
      detail: `invalid Pi model "${raw}" — expected "<model>" or "<provider>/<model>", optionally ending in ":<thinking>"`,
    });
  }
  return ok({
    backend: 'pi',
    ...(provider !== undefined ? { provider: provider as PiProvider } : {}),
    model: model as PiModel,
  });
}

/** A bare backend target: the backend's service defaults, no per-target pin. */
export function bareTarget(backend: AgentBackendName): AgentTarget {
  switch (backend) {
    case 'claude':
      return { backend: 'claude' };
    case 'pi':
      return { backend: 'pi' };
    case 'agy':
      return { backend: 'agy' };
    default:
      return assertNever(backend);
  }
}

/**
 * Parse a backend and optional model into an AgentTarget — the one parser behind a skill's
 * `backend:`/`model:`/`fallback:` and the chat fallback env. Claude and Pi take a model;
 * agy's model is service-wide.
 */
export function makeAgentTarget(
  backend: AgentBackendName,
  model: string | undefined,
): Result<AgentTarget, AgentTargetError> {
  if (model === undefined) return ok(bareTarget(backend));
  switch (backend) {
    case 'agy':
      return err({ kind: 'model-needs-claude-or-pi' });
    case 'pi':
      return parsePiTarget(model);
    case 'claude': {
      const parsed = makeClaudeModel(model);
      return parsed.ok
        ? ok({ backend: 'claude', model: parsed.value })
        : err({ kind: 'invalid-claude-model', detail: parsed.error });
    }
    default:
      return assertNever(backend);
  }
}

/** Whether two targets name the same backend, provider and model pin. */
export function sameTarget(a: AgentTarget, b: AgentTarget): boolean {
  const left = requestedModel(a);
  const right = requestedModel(b);
  return (
    a.backend === b.backend && left?.provider === right?.provider && left?.model === right?.model
  );
}

/**
 * `pi`, `claude (sonnet)` or `pi (desktop-vllm/deepseek-v4.1-flash)` — a target as logs,
 * notices and duplicate-target errors name it.
 */
export function describeTarget(target: AgentTarget): string {
  switch (target.backend) {
    case 'agy':
      return 'agy';
    case 'claude':
      return target.model === undefined ? 'claude' : `claude (${target.model})`;
    case 'pi':
      if (target.model === undefined) return 'pi';
      return target.provider === undefined
        ? `pi (${target.model})`
        : `pi (${target.provider}/${target.model})`;
    default:
      return assertNever(target);
  }
}

/**
 * Where a run may go when its primary target cannot serve, in order of preference. No target
 * repeats. Minted only by makeFallbackChain.
 */
export type FallbackChain = readonly AgentTarget[] & { readonly __brand: 'FallbackChain' };

export function makeFallbackChain(targets: readonly AgentTarget[]): Result<FallbackChain, string> {
  const repeated = targets.find((target, index) =>
    targets.slice(0, index).some((earlier) => sameTarget(earlier, target)),
  );
  return repeated === undefined
    ? ok(targets as FallbackChain)
    : err(`names ${describeTarget(repeated)} more than once`);
}

export const NO_FALLBACK = [] as readonly AgentTarget[] as FallbackChain;

/** The per-run model request a target makes: Claude and Pi targets can pin one. */
export function requestedModel(target: AgentTarget): AgentModelSelection | undefined {
  switch (target.backend) {
    case 'agy':
      return undefined;
    case 'claude':
      return target.model === undefined ? undefined : { model: target.model };
    case 'pi':
      if (target.model === undefined) return undefined;
      return {
        ...(target.provider !== undefined ? { provider: target.provider } : {}),
        model: target.model,
      };
    default:
      return assertNever(target);
  }
}

/** Service-wide model defaults, keyed by the backend they were configured for. */
export type ServiceModelSelections = Readonly<
  Partial<Record<AgentBackendName, AgentModelSelection>>
>;

/**
 * The model selection for one run on `backend`. A per-run request (a skill's `model:`) wins
 * field by field; a service default only ever applies to its own backend — RECLAW_PI_MODEL
 * names a vLLM model and must never reach `claude --model`. Undefined means "backend default".
 */
export function resolveModelSelection(
  backend: AgentBackendName,
  requested: AgentModelSelection | undefined,
  serviceDefaults: ServiceModelSelections,
): AgentModelSelection | undefined {
  const selection = { ...serviceDefaults[backend], ...requested };
  return Object.keys(selection).length > 0 ? selection : undefined;
}

/**
 * The service defaults for scheduled runs: Pi's model replaced by `scheduledPiModel` (the
 * provider and every other backend are untouched). Unset means scheduled runs share the chat
 * defaults. Chat keeps `serviceDefaults` as is.
 */
export function scheduledModelSelections(
  serviceDefaults: ServiceModelSelections,
  scheduledPiModel: string | undefined,
): ServiceModelSelections {
  return scheduledPiModel === undefined
    ? serviceDefaults
    : { ...serviceDefaults, pi: { ...serviceDefaults.pi, model: scheduledPiModel } };
}
