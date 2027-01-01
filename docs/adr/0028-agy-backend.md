# ADR 0028: agy Is a Third Agent Backend

- Status: Accepted
- Date: 2026-12-31
- Deciders: Reclaw maintainers

## Context

Reclaw runs its agent as a CLI: `claude` or `pi`. The user wants `agy`, Google's Antigravity CLI, beside them, as the
service's backend, for one skill, or as a fallback.

`AgentBackend` assumed that flags describe a run completely and that the prompt goes to stdin as it is. agy breaks both
assumptions. What follows was measured on agy 1.6.1.

- **No flag for a system prompt or a tool list.** Both belong to an agent file, permissions to a settings file.
- **Stdin is read only as stream-json,** and a message is silently cut somewhere above 190 KB. Reclaw's documents can
  be 400,000 characters.
- **Commands run in agy's own sandbox.** It hides `/run`, and with it `/run/current-system/sw/bin`, and has no network
  until a rule opens it. It also hides `~/.ssh` and most of `~/.config`, including `~/.config/gh`, until a `read_file`
  rule mounts a path explicitly. A `web-reader` run disables that inner sandbox and runs inside Reclaw's outer one instead.
- **The result joins all messages of a turn,** narration included.
- **A refused tool is a success:** exit code 0, status `SUCCESS`, an empty answer.
- **The login is looked for in the desktop keyring,** except in an SSH session, where a file is used. Reclaw's service
  is not in an SSH session, and the homelab has no keyring: agy worked in every terminal and was signed out in the
  service.

## Decision

- **`AgentBackend` is a union.** An `ArgvBackend` (Claude, Pi) builds argv. A `FileBackend` (agy) plans a launch: argv,
  stdin and files. Planning is pure. The runner writes the files to a private directory and removes it after the run.
  Nothing is installed in `~/.gemini`, where it would reach the user's own agy sessions.
- **agy's sandbox stays on for ordinary runs, except for a skill that says `hostAccess: true`.** Commands reach the user's files, and the web in
  a run with a web tool. The runner resolves `PATH` into the Nix store, so the tools are found, and a run with commands may always read the store: the
  sandbox mounts only what may be read, and without the loader no program starts. There is no `command(…)` permission rule,
  because agy's docs let a command that matches one leave the sandbox. Measured, the rule alone did not take one out. A `web-reader` run
  instead wraps agy in Reclaw's outer sandbox (below).
- **A chat run with commands and a web tool gets the GitHub CLI's login read-only, and pushes over HTTPS.** agy's sandbox hides
  the config directory even with `read_file(*)`; an explicit `read_file(<configHome>/gh)` mounts it read-only, where
  `<configHome>` is an absolute `XDG_CONFIG_HOME` or `~/.config`, so `gh` is logged in and can open pull requests. The sandbox
  reaches GitHub over HTTPS through its proxy but not SSH port 22, and `~/.ssh` stays hidden, so the agent is told to push with
  `git -c credential.helper='!gh auth git-credential' push https://github.com/OWNER/REPO.git BRANCH`. Scheduled sandboxed runs
  get no GitHub CLI config: the four GitHub-activity skills keep the host-collected `git-activity` input, and a scheduled
  sandboxed run's prompt tells it that the user's reply, which continues as a chat turn in the same sandbox, gets the login
  then.
- **`hostAccess` turns the sandbox off for one skill's run.** The watchdog and the quality monitor check systemd, Redis and
  Kubernetes, which no rule opens. Their runs get `enableTerminalSandbox: false` and `command(*)`, because a headless run
  refuses each command no rule allows. That is what these skills can do on Claude and Pi. A list of allowed commands was
  rejected: the checks are shell scripts, and a critical finding is investigated freely. The setting says what the skill
  needs, not what agy should do, and a `web-reader` cannot have it. `credential-health` is an in-process script skill: it
  spawns `scripts/credential-health.ts` on the host, so `agy usage` works without an unsandboxed LLM run.
- **`web-reader` skills run on agy inside Reclaw's outer bubblewrap sandbox (ADR 0017).** Reclaw wraps the whole agy
  process and turns agy's inner command sandbox off: `enableTerminalSandbox: false`, `commandExecutionPolicy: 'off'`,
  `toolPermission: 'request-review'`, `agentMode: ''`, with `command(*)` allowed when Bash is granted so headless agy runs
  commands, and with host skills, cortex hooks and static memory suppressed. The run directory is mounted read-only at the
  same path; the sandbox home contains only the sanitized login, and the host's `~/.gemini/antigravity-cli` brain,
  conversation database and settings are not mounted. `/etc/hosts` joins the system mounts because agy's embedded language
  server binds `localhost`; no other agy runtime files (its builtin directory or agentapi shim) are needed for a web-reader run.
  `parseSkillConfig` accepts agy as a `web-reader` backend or fallback; `src/infra/workspace-skills.test.ts` checks that
  every workspace `web-reader` skill (paused included) has a `fallback` on another backend under every `AGENT_BACKEND`.
  Six follow `AGENT_BACKEND` (so agy is a primary when selected); `discount-watch` and `espresso-price-watch` remain pinned
  to Pi with a Claude fallback. `core/agent-sandbox.ts` says which backends can.
- **For ordinary runs, the workspace and its git directories are writable inside agy's sandbox.** agy's `write_file(*)` opens
  non-workspace paths only, so the settings file also carries explicit `write_file(<cwd>)` and
  `write_file(<gitDir>)` rules for the workspace and its .git directory (including a linked worktree's gitdir and its
  shared repository). The run directory (`--add-dir`) is deliberately left out: it holds the run's plan files and stays
  read-only (#57).
- **Cortex reaches agy through a `PreInvocation` hook.** When the run holds `recall` and
  `resolveCortexAgyHookScript()` finds cortex's agy hook script, the launch plan writes `hooks.json` into
  the run's private plugin directory and names it in the agent file's `hooks:` frontmatter. The hook runs
  `bash <script> pre-invocation`, wiring Cortex live recall and surface injection into the agy run. When the script is
  absent, the static .claude/cortex-memory.local.md context (`CORTEX_MEMORY_CONTEXT_PATH`) remains as the fallback; the
  static file is not included alongside the hook (#59).
- **Chat and scheduled runs have separate agy agents.** `AgentOptions.sessionKind` (`chat` by default, `scheduled` for
  scheduled skills, research and memory-summary runs) selects `--agent reclaw` or `--agent reclaw-scheduled`, each
  with its own plugin directory, plugin name and agent file. In `conversation_summaries.db`, `agent_name` then
  separates interactive conversations from scheduled work, so transcript consumers can tell them apart (#59).
- **Host-collected skill inputs replace letting a sandboxed run read the host.** `SkillConfig` may declare
  `hostInputs` from the closed `HostInputName` set (`merge-desk-list`, `evolve-digest`, `git-activity`); a web-reader
  or script skill cannot. Before building a scheduled skill's prompt, the scheduled handler resolves them on the host
  through `createHostInputResolver()` and interpolates the typed values (`{{mergeDeskList}}`, `{{evolveDigestPath}}`,
  `{{gitActivity}}`) as prompt variables. The handler passes the skill id and configured timezone so local-day and
  previous-month cutoffs use the user's timezone. `morning-briefing` declares `merge-desk-list`
  (`execFile('merge-desk', ['list'])`) instead of asking for `hostAccess`; `reclaw-evolve` declares `evolve-digest`,
  which scans the past seven days of conversational transcripts on Claude, Pi and agy (filtering out scheduled runs,
  cortex calls and non-reclaw workspaces), builds the digest in the pure core and writes it atomically to
  `~/.cache/reclaw/reclaw-evolve/digest.json` (mode 0600). `evening-journal`, `weekly-review`, `monthly-review` and
  `insights-engine` declare `git-activity`: the host adapter (`src/infra/git-activity.ts`, pure core
  `src/core/git-activity.ts`) runs `gh api` through `execFile` argument arrays (no shell) with the host's GitHub
  login, bounded branch concurrency (8), a 60 s per-call timeout and a 300 s overall deadline, parses strict JSONL,
  dedupes commits by SHA (preferring main/master, then code-point branch order), and formats messages or per-branch
  counts with open PRs. Failures become `(git-activity failed: ...)` or partial data prefixed with
  `(git-activity incomplete — ...)`, never `ALL_CLEAR`. None of these skills request `hostAccess` or read the host's
  masked directories from inside the sandbox (#58, #59).
- **`cortex-usefulness` is an in-process script skill over Claude, Pi and agy transcripts.**
  `workspace/skills/cortex-usefulness.ts` reads all three backends directly with `listAgyConversations`, with no shell
  prompt and no `hostAccess` (#58, #59).
- **The reply is the last message,** put together from the stream. A run without one has failed, whatever agy calls it, and
  the backend names the kind. A refused tool is `configuration`: the same run is refused again here, and another backend
  can serve it. Output that stops before the result, or a run that ends at a tool call, is `protocol`. A run that answered
  despite a refusal is delivered, and the refusal is logged.
- **A long prompt is a file** in the run's directory, and the message says to read it.
- **The login is the file, sanitized for sandboxed runs:** every run sets `AGY_CLI_FORCE_FILE_TOKEN_STORAGE`. A
  sandboxed `web-reader` run gets `~/.gemini/antigravity-cli/antigravity-oauth-token-unified` with its `refresh_token`
  removed and the empty `antigravity-oauth-token-unified-session` flag file, which agy requires to read the unified token.
  `agyAuthFile` parses the RFC3339 expiry, truncating nanoseconds, and returns `expiring` within the same five-minute
  window agy itself uses for renewal; the host renewal run refreshes the token before the sandbox opens. Measured on agy
  1.6.1: agy accepts the token without `refresh_token` while it is not near expiry, but refuses to start without the empty
  session flag.
- **The model is service-wide** (`RECLAW_AGY_MODEL`); unlike Pi, agy targets cannot pin a model. An agy id includes the effort.
- **A run that may delegate brings its helper.** agy has no subagent of its own, and calls only those the main agent's file
  names. The helper has the same tools and sandbox, and cannot delegate further.
- **For ordinary runs, the agent is given what agy does not read:** the workspace's `CLAUDE.md` and, when no Cortex
  hook is active, the memories cortex keeps ready. A sandboxed `web-reader` run gets neither.
- **The backend names are one list,** `AGENT_BACKEND_NAMES`, which config, skills, sessions and jobs parse against.

## Consequences

- A skill that needs systemd, Docker, Kubernetes, Redis or `~/.config` needs `hostAccess` to do its work on agy. Without it
  the agent is told that a service it cannot reach is not known to be down.
- A `web-reader` run on agy no longer has the passwordless `sudo` and host reach of an ordinary agy run: its commands run
  in Reclaw's outer sandbox, with agy's own command sandbox off. Its sanitized access token can still be exfiltrated until
  it expires, as ADR 0017 records for every sandboxed backend.
- A skill with `hostAccess` gives Gemini the user's whole account, passwordless `sudo` included. Only its prompt says
  read-only. A reply to its message is a chat turn, and is in the sandbox again. agy keeps the system prompt a
  conversation started with, so the skill's own run is told that already.
- An agy chat with a web tool can push over HTTPS and open pull requests with `gh`, whose config is mounted read-only into
  its sandbox; SSH keys remain hidden and unreachable. Scheduled sandboxed agy runs get no GitHub login: the four
  GitHub-activity skills get their commits, branches and open PRs from the host-collected `git-activity` input, which uses
  the host's `gh` login before the run, so they follow `AGENT_BACKEND` and can run on agy; `roadmap-mapping`'s best-effort
  `git fetch` degrades to local refs without SSH or GitHub auth. A scheduled `hostAccess` run is on the host, where `gh` and
  its login already are.
- The GitHub token in the config directory is readable by a sandboxed agy chat run with a web tool and can be exfiltrated
  through the web access that run has; the mount is read-only and limited to those chat runs.
- agy keeps the tools and system prompt a conversation started with. A reply to a scheduled skill's message has that
  skill's tools, not chat's. A scheduled sandboxed run is therefore told that the reply, which continues as a chat turn in
  the same sandbox, gets the GitHub login.
- `--no-server` is required: a shared agy server would run the commands outside the run's scope (ADR 0013).
- `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` is in the binary and not in the docs. If a later agy drops it, runs fail as
  `provider-authentication` and fall back, and `credential-health` reports the login.
- **Quota and billing errors are classified from the 1.6.1 binary.** `DIAGNOSTIC_RULES` covers the agy 1.6.1 quota
  and billing error strings found in the binary (`quota limit`, `quota exhausted`, `exhausted your quota`,
  `spending limit`, `prepaid balance is insufficient`, alongside the earlier terms). Live verification against an
  actual depleted quota window remains pending (#61): a wording that is still missing makes the run a task failure,
  which does not fall back.
- When cortex's agy hook script is absent, `recall`-holding agy runs still receive the static
  .claude/cortex-memory.local.md (`CORTEX_MEMORY_CONTEXT_PATH`), but live recall and surface injection do not run in
  that mode.
- `cortex-usefulness` (in-process script) and `reclaw-evolve` (via the host `evolve-digest`) both read agy transcripts;
  Cortex extraction does too. The evolver sees only `reclaw` chat conversations; the usefulness scanner includes
  `reclaw-scheduled` too.
