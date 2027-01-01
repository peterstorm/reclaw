# Agy grants review — remediation plan

- **Branch:** `refactor/agy-grants`
- **Review Run Directory:** `/home/peterstorm/dev/claude-plugins/reclaw-deepen-distill/.claude/reviews/review-and-fix-runs/run.agydistill1`
- **Result digest:** `5e03cd9c49807806415250041030f489f4e3040c7b11b498ca2dc87d1a7af2e2`
- **Policy publication:** `/home/peterstorm/dev/claude-plugins/reclaw-deepen-distill/.claude/reviews/review-and-fix-runs/run.agydistill-p1` (`runId`: `run.agydistill-p1`, `dispositionDigest`: `15691d93bc516bca8d83f24be518e13e7a37b951e20a9431ea8612adecc382fe`)
- **Frozen review scope:** `src/infra/agent-backends/agy-backend.ts`, `src/infra/agent-backends/run-directory.ts`
- **Additional paths touched by this remediation:** `src/infra/agent-backends/agy-backend.test.ts`, `src/infra/agent-backends/run-directory.test.ts`, `.claude/plans/2027-01-01-agy-grants-pr-remediation.md`

## Surviving critical findings

None. The review found 0 surviving criticals and 6 advisories.

## Advisory dispositions (all accepted)

| Advisory | Reason | Accepted fix |
| --- | --- | --- |
| `pr-test-analyzer-1` | Accepted: add an assertion that a sandboxed no-GitHub run is still told it reaches the web and files, but not sudo, systemd or Docker, and must not call an unreachable service down. | Added the reach assertion to the chat-without-web test. |
| `pr-test-analyzer-2` | Accepted: stub `XDG_CONFIG_HOME` to undefined and assert configHome falls back to `join(homedir(), '.config')`. | Added the unset-environment branch to the XDG test. |
| `type-design-analyzer-1` | Accepted: `sandboxReach` takes one `SandboxReach` union that pairs no-GitHub with `sessionKind`, making the impossible GitHub-login/scheduled pair unrepresentable. | `sandboxReach` now takes `{kind:'github'}` or `{kind:'no-github', sessionKind}`. |
| `architecture-tech-lead-1` | Accepted: narrow `agentFile` to the tool set and sandbox flag, and compute main and helper tool sets in `planLaunch` so no synthetic Grants record exists. | `agentFile` takes `AgentFileFacts`; `planLaunch` computes `mainTools`/`helperTools`; only `settingsFile` receives `Grants`. |
| `code-simplifier-1` | Accepted: host command notes call `sandboxReach` with the GitHub variant, dropping the ignored `sessionKind` argument. | Host branch calls `sandboxReach({kind:'github'})`. |
| `code-simplifier-2` | Accepted: derive GitHub login from one `hasGithub(grants)` predicate and make the sandbox `Commands` variant payload-free. | `Commands.sandbox` has no payload; `commandNotes` and `settingsFile` use `hasGithub`. |

## Refuted findings audit

None. No findings were refuted; the run had no criticals and no refutation panel.

## Declared defect-family accounting

Zero surviving criticals, so no repair group or enrolled check is required. `defectFamily` is declared `not-required`.

## Validation commands

- `bunx biome check src/infra/agent-backends/agy-backend.ts src/infra/agent-backends/agy-backend.test.ts src/infra/agent-backends/run-directory.test.ts`
- `bunx tsc --noEmit`
- `bunx vitest run src/infra/agent-backends/agy-backend.test.ts src/infra/agent-backends/run-directory.test.ts` — 121 pass
- `bunx vitest run` — 236 files, 5727 tests pass
- `bun /home/peterstorm/dev/claude-plugins/loom/engine/src/cli.ts helper change-check --base HEAD`
