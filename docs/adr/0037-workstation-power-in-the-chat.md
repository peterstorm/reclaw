# ADR 0037: Workstation Power in the Chat

- Status: Accepted
- Date: 2026-12-31
- Deciders: Reclaw maintainers

## Context

The AI workstation has no Wake-on-LAN and sits behind a Shelly Plug M Gen3 with "Restore AC Power Loss = Power On". Turning it
on means dropping and restoring AC, and turning it off cleanly means SSH poweroff, waiting for the draw to fall, then opening the
relay. `scripts/workstation-power.ts` already did this from a shell, with the pure decisions in `src/core/workstation-power.ts` and
the I/O in `src/infra/workstation-power.ts`. The user away from home wanted it from the chat instead. The script cannot run inside
`agy`'s sandbox: it needs LAN IPs, `sops` and SSH.

## Decision

- **Reclaw answers `/power` itself.** `status` (the default), `on`, `off` and `off --force` route to `src/orchestration/power-desk.ts`
  in the host process, using the same core decisions, messages and adapter as the script.
- **Only in the private chat of an authorized user.** Both commands and their buttons are refused elsewhere.
- **The core decides, the desk carries it out.** De-energised just closes the relay; standby cycles AC for `cycleOffMs` first, since a
  live PSU does not boot from a closed relay alone. `off` on standby opens the relay directly; on a running machine it runs SSH
  poweroff (a non-zero exit as the connection drops is expected; the draw is the proof), polls until standby, then opens the relay.
- **A risky off asks first with buttons.** A running machine at 400 W or more, or a forced hard cut, gets a single-use confirmation
  token in the message: 5 minutes, at most 32 pending, pruned on lookup and write. A shutdown that does not reach standby leaves the
  relay closed and offers the force cut button instead.
- **One power change at a time.** While `on` or `off` is in flight, another one is refused with `POWER_BUSY`; status checks stay
  available. The lock is taken before detached work starts and released in its `finally`.
- **The chat gets an immediate acknowledgement, then the result.** Detached failures are logged and sent to the chat; a Telegram
  send that fails is logged too, never left as an unhandled rejection.

## Consequences

- The plug login and SSH stay in the host process; no agent needs them and no skill can call them from its sandbox.
- Boot waits up to 120 seconds and a graceful shutdown up to 180 seconds, polling every 3 seconds. A restart of reclaw loses pending
  confirmations, and an in-flight change ends where it was.
- A failed Telegram acknowledgement leaves the relay untouched. A change whose result message cannot be sent still happened, and the
  log has the reason.
- `scripts/workstation-power.ts` remains for a terminal at the homelab; both paths share the same core and adapter.

## Rejected alternatives

- **A skill script.** It would need the LAN and secrets inside an agent sandbox, and the prompt would be a slower path to a button.
- **No confirmations.** One accidental `off --force` would hard-cut a running workstation; the buttons make the risk explicit.
- **A queue for power changes.** A second change behind a slow one is almost always a mistake; refusing it is clearer.
