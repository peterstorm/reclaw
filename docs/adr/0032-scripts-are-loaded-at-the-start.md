# ADR 0032: Scripts Are Loaded at the Start

- Status: Accepted
- Date: 2026-12-31
- Deciders: Reclaw maintainers

## Context

Reclaw picks up a skill as soon as its YAML is there. For a prompt that is all there is to it. A script (`script:`) is a
module of the service itself, and was imported when its job first ran.

The checkout that the service runs from is also where updates arrive, some minutes before the restart. In that time the
process has the old modules in memory and finds the new files on disk. On 2026-12-31 an update brought two
scripts. The scheduler saw that both had missed their time that day and ran them at once. They imported modules that were
loaded hours before and did not have the new exports yet, and failed three times each.

A script that was there before is no safer. A weekly one that had not run since the start was imported from the
updated files just the same.

## Decision

- **Every script is loaded at the start,** from the first complete registry. The process has one version of its code.
- **A script that comes later waits for a restart.** Its skill is not given to the scheduler, so it is not run and not caught up
  on, and neither is what depends on it. The log names it once. After the restart the catch-up finds that it never ran, and runs it when it is still in time.
- **A job for such a script fails and says why:** `/run` can still ask for one.
- **A script that cannot be loaded is logged at the start,** and does not stop the service. Its jobs fail with the reason.

## Consequences

- Dropping a new script into the skills directory of a running service is not enough any more, and neither is
  pointing `script:` at another file. Other YAML changes of a loaded script, such as its schedule, still work at once, and so does everything about prompt skills.
- A changed script runs as it was at the start. That was already so for one that had run once.
- The start reads some more modules, about a dozen scripts now.

## Rejected

- **Import the new files past the module cache.** Only the script itself would be new, not what it imports.
- **Restart when a script arrives.** A restart ends the chat turn that may be installing the update.
- **A message in the chat for each script that waits.** Whoever installs an update restarts reclaw anyway, so it would come with
  every such update and ask for nothing new.
- **Catch up on nothing new.** The regular run would fail the same way, only later.
