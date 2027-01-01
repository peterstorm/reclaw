# ADR 0016: Fallback Chains, Chosen by How Far a Failure Reaches

- Status: Accepted
- Date: 2026-12-22
- Amended: 2027-01-01 — Pi targets can pin a provider and model; backend-scope failures separate Pi providers
- Deciders: Reclaw maintainers
- Amends: ADR 0010 (failure kinds), ADR 0015 (chat fallback target, resume rule)

## Context

A fallback was one target, and `planFallback` ignored it when it named the backend that had just
failed. Skills declared `{ backend: claude, model: sonnet }`, written while `AGENT_BACKEND` was
`pi`. When the service moved back to `claude` on 2026-12-17, 26 skill fallbacks and the chat
fallback stopped being able to run, with no error. A Claude usage limit would have stopped chat
and nearly every skill.

Two failures were also misread. "There's an issue with the selected model (claude-opus-5.5)"
failed a chat turn on 2026-12-14 and `roadmap-relate` on 2026-12-21, three attempts each, because
it was classified as an unknown process exit: retryable, no fallback. "can't use your Claude
subscription" was classified the same way. The model came from `~/.claude/settings.json`, which
every unpinned Claude run inherits.

## Decision

1. **A fallback is an ordered chain** (`FallbackChain`): `fallback: [{ backend: claude, model:
   sonnet }, pi]` on a skill, `RECLAW_CHAT_FALLBACK=claude:sonnet,pi` for chat. A single target
   stays valid. A repeated target, or a skill's own explicit target, is a parse error. Claude and
   Pi targets can pin a model: a Pi model is `<model>[:thinking]` or
   `<provider>/<model>[:thinking]` (`pi:desktop-vllm/deepseek-v4.1-flash-1214-duo-tp2:max`), and a
   provider pin overrides `RECLAW_PI_PROVIDER` for that target. Agy has one service-wide model
   (`RECLAW_AGY_MODEL`).
2. **Each failure has a scope** (`failureScope`): `task`, `model` or `backend`. A `task` failure
   never falls back. A `model` failure rules out that target only. A `backend` failure rules out
   every target on that backend, except Pi: there the provider is the endpoint, so a failure on
   one Pi provider leaves targets on another provider available.
3. **`planFallback` picks the first target no earlier attempt rules out.** No target runs twice,
   so a run makes at most one attempt per target. One loop, `runWithFallback`, serves skills and
   chat.
4. **New failure kind `model-unavailable`**: not retryable. A past-due subscription is
   `provider-billing`. `configuration` has backend scope, because that is how a missing CLI is
   reported. An ENOENT inside a run no longer counts as `configuration`: it is usually the task's
   own missing file, and rerunning that task would repeat its side effects.
5. **Chat resumes on its own backend.** A fallback to another model on the conversation's backend
   resumes the session. One on another backend starts fresh, as in ADR 0015.
6. **`RECLAW_CLAUDE_MODEL`** pins the model of every Claude run that names none. Claude ids with
   dots are refused at parse time.
7. **Inert fallbacks are logged** at startup and when a skill (re)loads, because only the service
   knows `AGENT_BACKEND`.

## Consequences

- The chains work whichever backend is primary, so changing `AGENT_BACKEND` needs no skill edits.
- `claude:sonnet` comes before `pi` so that a refused model keeps the conversation and its context.
  A usage limit skips Sonnet at once, since the limit belongs to the account.
- `backend` scope is deliberately coarse for Claude and agy. A limit on one Claude model also
  skips the others; for Pi, two targets on the same provider are both skipped, while a different
  provider (GitHub Copilot vs a local desktop server) remains available.
- A dead backend is still tried first on every run. There is no cooldown.
- An unpinned target and a pin that resolves to the same model count as different, so a refused
  model can cost one extra failed start.

## Alternatives rejected

- **A global fallback for every skill.** Rejected on 2026-10-18: it hides outages and spends quota.
  Chains stay per skill.
- **Reversing the single target to `pi`.** It breaks again at the next backend change.
- **Claude's own `--fallback-model`.** It cannot leave Claude, and the message would not say that a
  fallback answered.

## Validation

- `src/core/backend-fallback.test.ts`: scope of every kind; Pi provider separation; property:
  no repeats, no return to a backend that is down, always terminates.
- `src/orchestration/fallback-run.test.ts`: the loop, including Pi provider fallback and
  cancellation.
- `src/orchestration/chat-handler.test.ts`: a refused model resumes the session on Sonnet.
- `src/infra/workspace-skills.test.ts`: every scheduled skill can leave its backend under both
  `AGENT_BACKEND` values.
- `src/core/agent-failure.test.ts`: the logged Claude and Copilot messages.
