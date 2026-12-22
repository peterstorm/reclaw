# ADR 0017: Skills That Read the Open Web Run in a Sandbox

- Status: Accepted
- Date: 2026-12-22
- Deciders: Reclaw maintainers
- Amends: ADR 0005 (its residual risk), ADR 0013 (what runs inside a run scope)

## Context

Eight scheduled skills read pages, feeds and search results that anyone can write. ADR 0005 limits
which tools and secrets a run gets, but not what `Bash` can reach, and on the host an ordinary run is
one command from root:

- passwordless `sudo`, and membership of the `docker` group;
- the user's systemd manager, which starts processes outside the run's scope;
- a Redis without a password, where a queued chat job runs with chat's full authority;
- `~/.ssh`, the sops key, and the refresh tokens of every CLI login.

So a page that talks the model into one shell command owns the machine. Hiding the credential files
would leave the first three open.

## Decision

A third permission profile, `web-reader`. Its run lives in a bubblewrap sandbox inside its run scope:

- **No privilege.** `no_new_privs`, no setuid wrappers, no nested user namespaces, its own PID
  namespace.
- **No host files** but the Nix store, Reclaw's `scripts`, `src`, `node_modules`, `package.json` and
  `tsconfig.json` (read-only), and the skill's **file grants**. The home directory is empty.
- **No network** but the **egress proxy**: one per run, on a unix socket, in the service process. It
  connects to public addresses on ports 80 and 443. It resolves a name once and dials the address it
  checked, so DNS rebinding gains nothing. The host's own global IPv6 networks count as private.
- **A short-lived login.** The run gets the access token, never the refresh token. A token within
  five minutes of expiry is first renewed on the host by a tool-less run.
- **No memory and no session.** Cortex tools are absent, and the run ends with no session id: a
  conversation that read the web is never resumed with chat's authority.

A skill names its files:

```yaml
permissionProfile: web-reader
files:
  read: [~/dev/notes/remotevault/learning/]   # trailing slash: a directory
  write: [~/.cache/reclaw/tech-digest-seen.txt]
```

`core/file-grants.ts` parses them. A grant cannot name a hidden path outside a short list, and can be
written only below `~/.cache/reclaw/` or `~/dev/notes/remotevault/`, never at the vault root (it holds
`.git` and `.obsidian`). A writable path that is a symbolic link is refused when the run starts.

It **fails closed**: if the sandbox cannot be opened, the run fails as `configuration`. It never runs
unsandboxed.

A test (`workspace-skills.test.ts`) fails when a scheduled or dependent skill's prompt mentions the
web and the skill is not a `web-reader`.

`roadmap-relate` both read the web and mapped the roadmap onto private repositories. The mapping is
now its own skill, `roadmap-mapping`, which runs afterwards on the host and never uses the web.

## Consequences

- The host needs `bwrap` and `socat` on the service's PATH (dotfiles `roles/reclaw`).
- A granted file is a mount point: it can be changed in place but not replaced by rename. Reclaw's
  scripts fall back to an in-place write on `EBUSY`; prompts are told.
- Replying to a web-reader's message starts from the message text, not from the run's session, and
  these runs leave no transcript for `reclaw-evolve`.
- A skill that needs a new file must be granted it. A read grant that does not exist fails the run.
- Pi can be sandboxed only with a provider on the public internet, not one on the LAN.

## Residual risk

- **The access token** is readable in the run and could be sent out. It works until it expires (hours).
- **Granted notes** can be sent out too. `curriculum-builder` reads the most.
- **Second-order injection.** What a web-reader writes (notes, signals, its Telegram message) is later
  read by runs with more authority: chat, `roadmap-mapping`, `memory-librarian`. Prompts say it is
  data; nothing enforces it.
- **A login that expires mid-run** fails the run and moves it to the next fallback.
- **Chat still reads the web unsandboxed**, with a person watching. `homelab-watchdog` keeps `sudo`.

## Rejected alternatives

- **Hide the credential files** from an otherwise ordinary run. `sudo`, Docker, systemd and Redis
  remain.
- **systemd sandboxing on the run scope.** Scopes accept resource limits, not `ProtectHome=` or
  namespaces.
- **A separate Unix user.** It needs its own logins and file ACLs across the vault, and still reaches
  Redis and the LAN.
- **A container.** A second toolchain image to keep in step with the host's; bubblewrap reuses the Nix
  store.
- **A domain allowlist in the proxy.** These skills search and follow links, so the list would be the
  whole web.
