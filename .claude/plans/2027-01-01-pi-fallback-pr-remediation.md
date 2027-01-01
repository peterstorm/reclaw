# Pi fallback review — remediation plan

- **Branch:** `feat/pi-model-fallbacks`
- **Review Run Directory:** `/home/peterstorm/dev/claude-plugins/reclaw-pi-fallback/.claude/reviews/review-and-fix-runs/run.pifallback1`
- **Result digest:** `2faa27ad82e25dc9e4ca159a4b478945a7cb84b23baedb342e7807fda83a93be`
- **Policy publication:** `/home/peterstorm/dev/claude-plugins/reclaw-pi-fallback/.claude/reviews/review-and-fix-runs/run.pifallback-p1` (`runId`: `run.pifallback-p1`, `dispositionDigest`: `b9b55df458260c6d7fabaab0095d9e3baa57d1de25de052bcaa3619d0bcb6901`)
- **Frozen review scope:** the committed branch change of `2cb5ba8` (whole-branch review, `files: null`): `README.md`, `docs/adr/0016-fallback-chains-and-failure-scope.md`, `docs/adr/0028-agy-backend.md`, `docs/multi-turn-sessions.md`, `src/core/backend-fallback.test.ts`, `src/core/backend-fallback.ts`, `src/core/model-selection.test.ts`, `src/core/model-selection.ts`, `src/core/skill-config.test.ts`, `src/core/skill-config.ts`, `src/core/types.ts`, `src/infra/config.test.ts`, `src/infra/config.ts`, `src/orchestration/chat-handler.test.ts`, `src/orchestration/chat-handler.ts`, `src/orchestration/fallback-run.test.ts`
- **Additional paths touched by this remediation:** `.claude/plans/2027-01-01-pi-fallback-pr-remediation.md`, `src/core/__fixtures__/fallback-chain.ts`, `src/main.ts`, `src/main.test.ts`, `src/orchestration/fallback-run.ts`, `src/orchestration/scheduled-handler.ts`, `src/orchestration/scheduled-handler.test.ts`. (All outside the frozen review scope; supportPaths names all seven.)

## Surviving critical findings

None. The review found 0 surviving criticals and 31 advisories.

## Advisory dispositions (all accepted)

| Advisory | Reason |
| --- | --- |
| `code-reviewer-1` | Accepted: resolve a bare Pi target's provider from the service default before comparing failure domains; add `FallbackDefaults` through `planFallback` and `runWithFallback`. |
| `code-reviewer-2` | Accepted: separate provider-scoped Pi failures from whole-backend spawn/configuration failures in `failureReach`. |
| `code-reviewer-3` | Accepted: make `bareTarget` an exhaustive switch over `AgentBackendName` with `assertNever`. |
| `silent-failure-hunter-1` | Accepted: `sameFailureDomain` resolves bare Pi targets through the service provider and is covered by a direct provider test. |
| `pr-test-analyzer-1` | Accepted: add a test distinguishing two Pi providers that share a model, in both `makeFallbackChain` and `planFallback`. |
| `pr-test-analyzer-2` | Accepted: add `primaryTarget` and skill-config coverage for a Pi model without a provider. |
| `pr-test-analyzer-3` | Accepted: the property test now calls the exported `sameFailureDomain` instead of copying its rule. |
| `pr-test-analyzer-4` | Accepted: parse the Pi model id and single optional thinking suffix separately and reject malformed colon forms. |
| `pr-test-analyzer-5` | Accepted: add a chat-handler test that a resumed Pi conversation resumes on a pinned Pi fallback target. |
| `pr-test-analyzer-6` | Accepted: add inert-fallback diagnostics tests for same-provider and cross-provider Pi chains. |
| `type-design-analyzer-1` | Accepted: `bareTarget`, `makeAgentTarget`, `describeTarget` and `requestedModel` switch exhaustively with `assertNever`. |
| `type-design-analyzer-2` | Accepted: `PiModel` parsing now enforces at most one colon with a valid model id and thinking token. |
| `type-design-analyzer-3` | Accepted: `effectiveProvider` resolves the pin or service provider once for `sameFailureDomain`. |
| `type-design-analyzer-4` | Accepted: `survivesOutageOf` now compares failure domains so a cross-provider Pi chain is not reported inert. |
| `comment-analyzer-1` | Accepted: `FailureScope` documentation now distinguishes backend scope from `failureReach`'s Pi provider reach. |
| `comment-analyzer-2` | Accepted: `sameFailureDomain` documentation now states how a bare Pi target resolves to the service provider. |
| `comment-analyzer-3` | Accepted: `survivesOutageOf` documentation now names provider outages and broken-binary configuration failures. |
| `comment-analyzer-4` | Accepted: `runChatTurn` documentation now says another model or provider on the same backend resumes the session. |
| `comment-analyzer-5` | Accepted: `PiModel` documentation now matches the enforced single thinking suffix. |
| `comment-analyzer-6` | Accepted: `describeTarget` JSDoc closes its third code span and names logs, notices and duplicate-target errors. |
| `comment-analyzer-7` | Accepted: README now explains failure domains and that a Pi chain across providers survives a provider outage. |
| `comment-analyzer-8` | Accepted: ADR 0016 now says a fallback that repeats a target or a skill's own explicit target is the parse error. |
| `architecture-tech-lead-1` | Accepted: `sameFailureDomain` resolves effective providers through `FallbackDefaults` supplied by the shell. |
| `architecture-tech-lead-2` | Accepted: `describeChatFallback` and `skillsWithInertFallback` now use failure domains, resolving Pi defaults. |
| `architecture-tech-lead-3` | Accepted: `failureReach` makes spawn/configuration whole-backend failures on Pi and quota/rate/auth/billing provider-scoped. |
| `architecture-tech-lead-4` | Accepted: the property test uses the exported `sameFailureDomain` as its oracle instead of a duplicate rule. |
| `code-simplifier-1` | Accepted: `describeTarget` narrows directly on the target union instead of re-deriving through `requestedModel`. |
| `code-simplifier-2` | Accepted: `bareTarget` now exhaustively returns the backend rather than falling through to agy. |
| `code-simplifier-3` | Accepted: `primaryTarget` delegates bare Claude and Pi targets to `bareTarget`. |
| `code-simplifier-4` | Accepted: `sameFailureDomain` resolves the bare Pi target's service provider before comparing. |
| `code-simplifier-5` | Accepted: share the `piTarget` fixture helper across the fallback tests instead of copying it. |

## Accepted advisory fixes

- **Failure domains resolve the service Pi provider:** `FallbackDefaults { piProvider }` is passed by chat, scheduled and main into `planFallback`; `sameFailureDomain` compares the pin or `RECLAW_PI_PROVIDER`, so a bare `pi` target belongs to its service provider's domain. `survivesOutageOf` uses the same domain comparison, so a cross-provider Pi chain is live for provider outages.
- **Failure reach is explicit:** `failureReach` returns `task`, `model`, `provider` or `backend`. On Pi, quota, rate limit, unavailable, auth and billing are provider-scoped; `configuration` and `spawn` rule out every Pi target. `failureScope` is derived from `failureReach` for its backend-independent `task`/`model`/`backend` projection.
- **Totality and parsing:** `bareTarget`, `makeAgentTarget`, `describeTarget` and `requestedModel` use exhaustive switches with `assertNever`; `describeTarget` narrows directly. `parsePiTarget` validates the model id and at most one thinking suffix separately, rejecting `glm:`, `a::b`, `x:y:z` and digit-led thinking tokens.
- **Tests:** shared `piTarget` fixture; provider-domain direct tests and property test using exported `sameFailureDomain`; bare-target provider resolution; broken-binary backend reach; same model on two providers; provider-less Pi targets in `primaryTarget` and skill-config; resumed Pi conversation on a pinned Pi fallback; inert-fallback diagnostics for same/cross-provider chains and service-provider dependence.
- **Comments and docs:** corrected all named comments in `backend-fallback.ts`, `model-selection.ts`, `chat-handler.ts`, `README.md`, ADR 0016 and `docs/multi-turn-sessions.md`.

## Refuted findings audit

None. No findings were refuted; the run had no criticals and no refutation panel.

## Declared defect-family accounting

Zero surviving criticals, so no repair group or enrolled check is required. `defectFamily` is declared `not-required`.

## Validation commands

- `node_modules/.bin/biome check src`
- `node_modules/.bin/tsc --noEmit`
- `VITEST_MAX_FORKS=4 node_modules/.bin/vitest run src/core/backend-fallback.test.ts src/core/model-selection.test.ts src/core/skill-config.test.ts src/orchestration/fallback-run.test.ts src/orchestration/chat-handler.test.ts` — 241 pass
- `VITEST_MAX_FORKS=4 node_modules/.bin/vitest run` — 236 files, 5772 tests pass
- `bun /home/peterstorm/dev/claude-plugins/loom/engine/src/cli.ts helper change-check --base HEAD`
