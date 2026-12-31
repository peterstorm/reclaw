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
  until a rule opens it.
- **The result joins all messages of a turn,** narration included.
- **A refused tool is a success:** exit code 0, status `SUCCESS`, an empty answer.
- **The login is looked for in the desktop keyring,** except in an SSH session, where a file is used. Reclaw's service
  is not in an SSH session, and the homelab has no keyring: agy worked in every terminal and was signed out in the
  service.

## Decision

- **`AgentBackend` is a union.** An `ArgvBackend` (Claude, Pi) builds argv. A `FileBackend` (agy) plans a launch: argv,
  stdin and files. Planning is pure. The runner writes the files to a private directory and removes it after the run.
  Nothing is installed in `~/.gemini`, where it would reach the user's own agy sessions.
- **agy's sandbox stays on, except for a skill that says `hostAccess: true`.** Commands reach the user's files, and the web in
  a run with a web tool. The runner resolves `PATH` into the Nix store, so the tools are found, and a run with commands may always read the store: the
  sandbox mounts only what may be read, and without the loader no program starts. There is no `command(…)` permission rule,
  because agy's docs let a command that matches one leave the sandbox. Measured, the rule alone did not take one out.
- **`hostAccess` turns the sandbox off for one skill's run.** The watchdog and the quality monitor check systemd, Redis and
  Kubernetes, which no rule opens. Their runs get `enableTerminalSandbox: false` and `command(*)`, because a headless run
  refuses each command no rule allows. That is what these skills can do on Claude and Pi. A list of allowed commands was
  rejected: the checks are shell scripts, and a critical finding is investigated freely. The setting says what the skill
  needs, not what agy should do, and a `web-reader` cannot have it.
- **`web-reader` skills do not run on agy.** Reclaw's sandbox (ADR 0017) forbids the nested user namespace agy's needs.
  A skill that names agy, as its backend or a fallback, does not load. One that follows `AGENT_BACKEND` fails there as
  `configuration`, which sends it to its next fallback. `core/agent-sandbox.ts` says which backends can, for both.
- **The reply is the last message,** put together from the stream. A run without one has failed, whatever agy calls it, and
  the backend names the kind. A refused tool is `configuration`: the same run is refused again here, and another backend
  can serve it. Output that stops before the result, or a run that ends at a tool call, is `protocol`. A run that answered
  despite a refusal is delivered, and the refusal is logged.
- **A long prompt is a file** in the run's directory, and the message says to read it.
- **The login is the file:** every run sets `AGY_CLI_FORCE_FILE_TOKEN_STORAGE`.
- **The model is service-wide** (`RECLAW_AGY_MODEL`), as Pi's is. An agy id includes the effort.
- **A run that may delegate brings its helper.** agy has no subagent of its own, and calls only those the main agent's file
  names. The helper has the same tools and sandbox, and cannot delegate further.
- **The agent is given what agy does not read:** the workspace's `CLAUDE.md` and the memories cortex keeps ready.
- **The backend names are one list,** `AGENT_BACKEND_NAMES`, which config, skills, sessions and jobs parse against.

## Consequences

- A skill that needs systemd, Docker, Kubernetes, Redis or `~/.config` needs `hostAccess` to do its work on agy. Without it
  the agent is told that a service it cannot reach is not known to be down.
- A skill with `hostAccess` gives Gemini the user's whole account, passwordless `sudo` included. Only its prompt says
  read-only. A reply to its message is a chat turn, and is in the sandbox again. agy keeps the system prompt a
  conversation started with, so the skill's own run is told that already.
- agy masks the GitHub login and SSH keys, so an agy chat can implement and commit, and somebody else pushes. The agent is
  told so.
- agy keeps the tools and system prompt a conversation started with. A reply to a scheduled skill's message has that
  skill's tools, not chat's.
- `--no-server` is required: a shared agy server would run the commands outside the run's scope (ADR 0013).
- `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` is in the binary and not in the docs. If a later agy drops it, runs fail as
  `provider-authentication` and fall back, and `credential-health` reports the login.
- **Not seen live: a spent quota.** Its wordings in `DIAGNOSTIC_RULES` come from the binary. A wording that is missing there
  makes the run a task failure, which does not fall back.
- `reclaw-evolve` and `cortex-usefulness` do not read agy's transcripts. Cortex does learn from them.
