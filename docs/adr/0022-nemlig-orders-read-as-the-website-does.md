# ADR 0022: nemlig.com Orders Are Read as the Website Reads Them

- Status: Accepted; ADR 0030 adds recipes and filling the basket
- Date: 2026-12-30
- Deciders: Reclaw maintainers

## Context

The user wants to spend less on food. The bank ledger (ADR 0020) shows a shop and an amount, never what was
bought. nemlig.com keeps every order with its products in the user's account, and has no public API.
Several open-source clients read the JSON behind its order pages with a plain HTTP login.

## Decision

- **A script body reads the user's own orders once a day** (`workspace/skills/grocery-sync.ts`) into a local
  SQLite **grocery ledger**. No model takes part. `scripts/groceries.ts` answers questions from it.
- **Only orders are read.** The adapter has no call that orders, or changes the basket. (Since ADR 0030
  another adapter can fill the basket. Nothing can order.)
- **The user logs in, in a terminal.** The command refuses to ask for a password without one, so it cannot
  come through Telegram. Only the session cookies are kept (about a year), in a file of the owner's.
- **One request at a time, one order a second at most.** After the first sync a day costs two or three
  requests.
- **An order is read the day after its delivery,** when it was charged, and again for 14 days: a refund
  changes it. The status number is not used, because clients saw the same number on an order to come.
- **An answer in another shape is an error,** with the names of the fields and never their values, which
  could be the user's address.
- **A login that ended is reported on that day.** The day is in the ledger, so a retry repeats a report that did not
  get through. Later runs are silent until the user logs in again.
- **A login and a sync take turns,** across processes, so that a sync under way cannot overwrite a new session.
- **A store gets one request a second at most,** whichever reader asks.

## Consequences

- nemlig can change or close these addresses any day. The sync then fails and says so.
- Automated access is not something nemlig offers. Its terms on it were looked for and not found.
- The ledger can be rebuilt from the account, so it needs no backup.
- Another store needs an adapter for `StoreGateway` and an entry in `STORES`. Netto is one (ADR 0023).

## Rejected alternatives

- **Existing clients** (nemlig-cli, nemlig-mcp, nemlig-rs). They can fill and place a basket, which is
  more than is needed here, and they would hold the login.
- **Order emails.** They would pass through the mail isolation of ADR 0018 for less detail.
- **A browser session.** Slower and heavier, and the plain login works.
