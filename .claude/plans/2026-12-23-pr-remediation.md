# /mail review and fixes (PR #32)

Branch `feat/mail-search-depth`. Scope: every file of the /mail feature since `4045aa5` (PR #31 and #32), reviewed in
four slices because one frozen diff was over the read budget: `run.mail-A-1` (core), `run.mail-B-1` (Gmail, isolated
model, handler, scripts), `run.mail-C-1` (config, Telegram, router), `run.mail-D-1` (main, README, CONTEXT).

## Critical

- `standalone-review:silent-failure-hunter-1` (slice D), upheld 3 to 0: a fatal Telegram polling failure exited 0, so
  `Restart=on-failure` did not restart Reclaw. **Repaired** in its own commit. Root cause (declared): the fatal path
  shared the signal handler and its exit code. Invariant (declared): a fatal polling failure exits 1 after the graceful
  shutdown; a signal exits 0. Sibling paths: none, the other fatal paths already exit 1. Regression test:
  `src/main.test.ts`, "a fatal polling error after bootstrap …", which failed before the fix.

## Advisories

120 decisions, each with its reason, are published in `policy.mail-{A,B,C,D}-1`. 59 accepted and fixed, 58 deferred,
3 dismissed. Deferred are mostly findings about older code in shared files; none was fixed here.

One accepted finding is fixed in part: a hidden `<p>` without an end tag now ends where a browser ends it, a hidden
`<li>` does not. Deciding that needs an element stack, and a wrong guess would show hidden text to the reader.

## Deviation

The registered remediation was not used. It installs a critical repair only through a check enrolled in
`.loom/verification-manifest.json`, and this repository has none. The repair was validated by hand: the test fails
without the fix and passes with it.

## Validation

`npx tsc --noEmit`, `npx biome check .`, `npx vitest run`, `bun scripts/verify-mail-isolation.ts`, the Change Gate.
