# Remediation: agy as an agent backend

- Branch: `feat/agy-backend` (reviewed at 1800883)
- Scope: the whole branch, 44 files
- Review run: `.claude/reviews/review-and-fix-runs/run.agy-review-2`, seven reviewers
- Policy publication: `run.agy-policy-1`, digest `901c9ebbb2ca0a5716017f38fd447dc49874956c2c8636d7e27d81414963aee1`,
  locator `/home/peterstorm/dev/claude-plugins/reclaw-agy/.claude/reviews/review-and-fix-runs/run.agy-policy-1`
- Surviving criticals: none. Declared Repair Groups: none, so the defect family is `not-required`.
- Refuted criticals: none; no reviewer reported a critical.
- `run.agy-review-1`, frozen before 1800883 and never answered, was abandoned as superseded by `run.agy-review-2`.

## Accepted fixes

- **A run without an answer fails, and with the right kind.** `parseResult` returns a `ParsedOutput`: the CLI's own words
  (`errorMessage`), or a failure the backend recognised itself, with its kind. A refused tool is `configuration` and goes to
  the next fallback; a missing result or a run that ends at a tool call is `protocol`. Both runners share one function.
  A refusal the run answered despite is logged.
- **Text the model gave up is discarded** (`discard_text`), from the preview and from a stopped run.
- **A full disk or too many open files is `spawn`,** which is retried; other file errors stay `configuration`.
- **Types.** Backend names are `AgentBackendName` everywhere, `AgentBackend` has a tag, and which backends run sandboxed,
  how each login is probed and the credential ids are total over the names.
- **A web-reader skill that names agy does not load.** The refusal at run time stays for `AGENT_BACKEND=agy`.
- **Credential health** says what `agy usage` said. `backendsInUse` is a pure function in the core.
- Tests, comments, README and ADR 0028 as listed below.

## Found while validating

A live run with `Bash` and no `Read` could start no command: agy's sandbox mounts only what may be read, and on NixOS the
loader is in the store. The grants table of `pr-test-analyzer-2` would have pinned that. A run with commands now always may
read `/nix/store`. No profile of reclaw has that combination today.

The Change Gate lints whole files, so the older silent `catch`es of the touched files now say why the failure is dropped,
and `.claude/linter/rules/config.json` lists the README's example of an agy model id.

One older sandbox test could not pass under the gate: it runs a script that needs packages, and the gate's copy only links
to them. It is now two tests, with every assertion kept; the one that needs packages runs where the checkout has them.

## Advisories

- `code-reviewer-1` **accepted**: True by reading: parseResult gives text null and no error, and streamedReply then returns progress.text. The backend will name the failure itself, so both runners agree.
- `code-reviewer-2` **accepted**: True: extractStreamDelta returns null for an ERROR step. A discard delta takes the abandoned text out of the preview and of a stopped run.
- `silent-failure-hunter-1` **accepted**: True. Loom's own agy worker already treats a missing result event as a failure (pi/agy-worker.ts:237).
- `silent-failure-hunter-2` **accepted**: True: denied is read only when text is null. The runner will log it.
- `silent-failure-hunter-3` **accepted**: True: ENOSPC or EMFILE is reported as a permanent configuration fault. Transient codes become the retryable spawn kind, and the wording covers reads.
- `silent-failure-hunter-4` **accepted**: True. agy usage --json carries status, and its error is dropped. It will be reported, and a login error in it recognised.
- `pr-test-analyzer-1` **accepted**: These two settings decide whether a command can leave the sandbox. The sandbox property will assert them.
- `pr-test-analyzer-2` **accepted**: A table test from tools to exact rules is cheap and guards every file grant.
- `pr-test-analyzer-3` **accepted**: Isolation from ~/.gemini is a security property without a test.
- `pr-test-analyzer-4` **accepted**: Wiring in main.ts without a test; the existing describe block takes one case.
- `pr-test-analyzer-5` **accepted**: Wiring in main.ts without a test; the existing describe block takes one case.
- `pr-test-analyzer-6` **accepted**: The forwarding in withLaunch is untested for four options.
- `pr-test-analyzer-7` **accepted**: Without the store PATH agy has no system tools on the homelab, and no test would notice.
- `pr-test-analyzer-8` **accepted**: Leftover prompt files are a privacy fault; colliding plan paths trigger the branch.
- `pr-test-analyzer-9` **accepted**: The lookup is untested; a temporary HOME makes it testable.
- `pr-test-analyzer-10` **accepted**: The selection moves to the core as a pure function with tests, and the login probe behind a port in credential-checks.
- `type-design-analyzer-1` **accepted**: Both strings become AgentBackendName, so a misspelt comparison does not compile.
- `type-design-analyzer-2` **accepted**: A literal tag rules out the mixed object and lets the runner switch exhaustively.
- `type-design-analyzer-3` **accepted**: Such a skill can never run on the target it names. Refused at load, as a fallback entry too; the runtime refusal stays for AGENT_BACKEND=agy.
- `type-design-analyzer-4` **accepted**: Ids are derived from the backend names and the probes are a total Record, so a new backend cannot go unmonitored.
- `comment-analyzer-1` **accepted**: The header overstates network access: read_url(*) is added only with a web tool.
- `comment-analyzer-2` **accepted**: The comment can be read as describing the empty value.
- `comment-analyzer-3` **accepted**: There are three backends now.
- `architecture-tech-lead-1` **accepted**: Same defect as code-reviewer-1, same fix.
- `architecture-tech-lead-2` **accepted**: True, and worse than stated: backend-reported is retryable with scope task, so a refusal repeats against the same grants and never reaches the fallback. The backend will return the kind it knows.
- `architecture-tech-lead-3` **accepted**: Accepted with another home: a total Record over the backend names in core/agent-sandbox.ts, because the skill parser in the core must read it too and cannot import a backend.
- `architecture-tech-lead-4` **dismissed**: FileBackend has one implementer, so a knob for this would be a seam with one adapter. Replacing a link into the Nix store by its target finds the same tools for any CLI, and ADR 0028 records why it is done.
- `architecture-tech-lead-5` **accepted**: Same defect as silent-failure-hunter-3, same fix.
- `architecture-tech-lead-6` **accepted**: Same defect as code-reviewer-2, same fix.
- `code-simplifier-1` **accepted**: The two names are easy to swap, and swapping them widens read access to every file.
- `code-simplifier-2` **accepted**: One rule written twice; one helper.
- `code-simplifier-3` **accepted**: Simpler, same behaviour.
- `code-simplifier-4` **accepted**: The note splits a table from the paragraph that explains it.

## Validation

- `tsc --noEmit`, `biome check .`, `vitest run`, `loom/scripts/lint-project.ts` for the changed files.
- Live, agy 1.6.1 through `runAgent` and `runAgentStreaming`: a command's output, and an answer without tools.
- The Change Gate: `helper change-check --base HEAD`.
- Known flake, not touched by this branch: "the ledger file › keeps a full-history answer as it came" failed once in three
  full runs before any edit, and passed alone three times.

## After the review: `hostAccess`

The user asked whether `homelab-watchdog` and `skill-quality-monitor` could run on agy too, instead of being pinned to
Claude, and accepted that such a run has the user's whole account, passwordless `sudo` included.

- **Measured on agy 1.6.1:** a `command(…)` rule alone leaves a command in the sandbox. `enableTerminalSandbox: false` takes
  it out, and a headless run then refuses each command no rule allows, so the run also gets `command(*)`.
- **`hostAccess: true` in a skill** says that its commands need the host. The parser refuses it for a `web-reader` and for a
  script. Claude and Pi ignore it: their commands have no sandbox. A test keeps the list of skills to those two.
- **One value decides:** `Commands` (`none`, `sandbox`, `host`) sets every agy setting, so they cannot disagree.
- **A reply is in the sandbox again.** agy keeps the system prompt a conversation started with, so the host run is told this
  already. Without that, a reply would report each service it cannot reach as down.
- An unusable session id of a scheduled run is now logged, and the rules for a script skill sit in one parser: both for the lint of touched files.
- The exchange calendar sweep of bond-kurs timed out in two full runs under load: it built a date formatter for each of its dates. It now shares one; the assertions are the same.
