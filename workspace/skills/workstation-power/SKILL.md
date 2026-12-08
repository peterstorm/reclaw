---
name: workstation-power
description: "Power the AI workstation (desktop, 192.168.0.80) on or off and read its power draw through the Shelly Plug it is plugged into. Use when the user says power on/off/boot/shut down/restart the workstation or desktop, 'is the workstation on', or asks what it is drawing, its watts or power usage. NOT for the homelab box or for services running on the workstation."
allowed-tools: Bash
---

# Workstation power (Shelly Plug M Gen3)

The workstation is Wi-Fi only (no Wake-on-LAN). It sits behind a Shelly Plug M Gen3 at `192.168.0.58`, and its BIOS has *Restore AC Power Loss = Power On*, so closing the plug boots it. One CLI does everything:

```bash
bun ~/dev/claude-plugins/reclaw/scripts/workstation-power.ts <status | power | on | off [--force]>
```

| User says | Command |
|---|---|
| "is it on?", "status" | `status` (relay, watts, state, whether it answers ping) |
| "what is it drawing?", "power draw", "watts" | `power` (e.g. `237.0 W`); use `status` for amps and volts as well |
| "power on", "boot it", "start the workstation" | `on` |
| "power off", "shut it down" | `off` (graceful: SSH poweroff, wait for the draw to fall, then open the relay) |
| "cut the power", "it is hung" | `off --force`: **hard power loss**; only when the user asks for it or a graceful off failed |

## How to read the output

- **running**: draw ≥ 10 W (idle about 220–340 W, model loading or inference can pass 900 W).
- **standby**: relay closed, draw under 10 W (about 2.5 W): shut down, PSU live. `on` cycles the relay (10 s off) so the BIOS boots it.
- **de-energised**: relay open, 0 W. `on` just closes it.
- `on` waits up to 2 minutes for the draw to rise and reports whether it answers ping. The services (vLLM on `:8000`) come up a few minutes after that: do not claim they are up from the ping alone.
- `off` that is still drawing after 3 minutes leaves the relay closed and says so. Report that; offer `--force`, never use it silently.

## Rules

- Anything that powers the machine down interrupts running inference or jobs. If the user asks for `off` or a restart and the draw is high (over about 400 W, i.e. the GPUs are busy), say so and confirm first.
- The plug login is in sops (`secrets/hosts/homelab/shelly.yaml`); the script reads it itself. Never print it, never put it in a command line.
- Plug limits are the firmware defaults (3000 W / 13 A); the plug is rated 10 A (about 2300 W).
