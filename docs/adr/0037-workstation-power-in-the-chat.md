# ADR 0037: Workstation Power in the Chat

- Status: Accepted
- Date: 2026-12-31
- Deciders: Reclaw maintainers

## Context

The AI workstation has no Wake-on-LAN and sits behind a Shelly Plug M Gen3 with "Restore AC Power Loss = Power On". Turning it
on means dropping and restoring AC, and turning it off cleanly means SSH poweroff, waiting for the draw to fall, then opening the
relay. `scripts/workstation-power.ts` already did this from a shell, with the pure decisions in `src/core/workstation-power.ts`
and the I/O inline in the script; this change extracts the plug, SSH and ping I/O to `src/infra/workstation-power.ts` so the
script and the chat share it. The user away from home wanted it from the chat instead. The script cannot run inside `agy`'s
sandbox: it needs LAN IPs, `sops` and SSH.

## Decision

- **Reclaw answers `/power` itself.** `status` (the default), `on`, `off` and `off --force` route to `src/orchestration/power-desk.ts`
  in the host process, using the same core decisions, messages, adapter and shared hardware workflow as the script.
- **A shutdown can be scheduled.** `off in <duration>` / `off at <time>` keeps one timer in the power desk (in memory, at most 7 days;
  a reclaw restart drops it). When it fires it runs the ordinary graceful `off`, so the busy-draw confirmation still applies; with `--force` it skips that confirmation (still a graceful SSH poweroff, never a hard cut).
  `schedule` shows it, `cancel` drops it.
- **Only in the private chat of an authorized user.** Both commands and their buttons are refused elsewhere.
- **The core decides, `src/orchestration/workstation-power.ts` carries it out.** The shared orchestrator sequences the port calls
  for both the desk and `scripts/workstation-power.ts`, with `DEFAULT_POWER_TIMINGS` (10 s AC cycle, 120 s boot wait, 180 s
  poweroff wait, 3 s poll). `OffPlan` has four exact variants: `already-off` when the relay is open; `open-relay` on standby,
  where there is no OS to shut down and the relay is simply opened (never SSH); `graceful` on a running machine without force,
  which runs SSH poweroff, polls until the draw shows the machine is no longer running (standby or de-energised), then opens the
  relay unless it was already de-energised; and `hard-cut` on a running machine with force, which opens the relay immediately.
  De-energised `on` closes the relay; standby cycles AC first, since a live PSU does not boot from a closed relay alone.
- **SSH failures are reported.** A failure with a definite exit code or errno other than 255 (such as sudo's exit 1, a missing
  ssh binary, or a permissions failure) fails fast and is reported to the chat instead of locking for the whole poweroff wait and
  offering a hard cut. Exit 255, signal kills / timeouts (`code: null`), or an unknown failure (the connection often drops as the
  remote powers off) is logged and the draw remains the proof; if shutdown times out, the message includes `(SSH poweroff failed: …)`.
- **A risky off asks first with buttons.** A running machine at 400 W or more, or a forced hard cut, gets a single-use confirmation
  token in the message: 5 minutes, at most 32 pending, pruned on lookup and write. A shutdown that does not reach standby leaves the
  relay closed and offers the force cut button instead.
- **One power change at a time.** While `on` or `off` is in flight, another one is refused with `POWER_BUSY`; status checks stay
  available. The lock is taken before detached work starts and released in its `finally`.
- **The chat gets an immediate acknowledgement, then the result.** Detached failures are logged and sent to the chat; a Telegram
  send that fails is logged too, never left as an unhandled rejection. A final result whose send fails is logged as a delivery
  failure and never reported as a failed power change.
- **The plug login is cached, not re-decrypted every call.** Credentials are decrypted with sops lazily on first use and cached in
  memory; the cache is evicted when a read fails or the plug answers HTTP 401, so rotated credentials are re-read, and the login
  never appears in a command line, log line or error message.

## Consequences

- The plug login and SSH stay in the host process; no agent needs them and no skill can call them from its sandbox.
- Boot waits up to 120 seconds and a graceful shutdown up to 180 seconds, polling every 3 seconds. A restart of reclaw loses pending
  confirmations, and an in-flight change ends where it was.
- A failed Telegram acknowledgement leaves the relay untouched. A change whose result message cannot be sent still happened, and the
  log has the reason.
- `scripts/workstation-power.ts` remains for a terminal at the homelab; both paths share the same core, adapter and hardware
  orchestration. The script skips the chat's confirmation prompts and concurrency lock and also offers a `power` subcommand.

## Rejected alternatives

- **A skill script.** It would need the LAN and secrets inside an agent sandbox, and the prompt would be a slower path to a button.
- **No confirmations.** One accidental `off --force` would hard-cut a running workstation; the buttons make the risk explicit.
- **A queue for power changes.** A second change behind a slow one is almost always a mistake; refusing it is clearer.
