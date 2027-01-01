# CONTEXT — Ubiquitous Language

Domain terms with ONE meaning each, used identically in code, tests, skills and vault docs.
Started 2026-10-18 with the learning context; add other contexts as they are named.

**`<vault>`** in paths below is the Obsidian vault root. The scripts (`scripts/*.ts`) read it from
`RECLAW_VAULT_ROOT` (default `~/dev/notes/remotevault`). The service reads it from
`OBSIDIAN_VAULT_PATH`, falling back to the workspace path.

## Learning (curriculum + recall loop)

Code: `src/core/{curriculum,master-note,study-log,study-plan,curriculum-moc}.ts`,
`src/orchestration/learn-command.ts`, `scripts/learn.ts`, skills `learn-*` and
`curriculum-builder`. Vault: `<vault>/learning/curriculum/`.

| Term | Meaning | Not to be confused with |
|---|---|---|
| **Curriculum** | The parsed registry (`<vault>/learning/curriculum/registry.yaml`): domains, subdomains, topics, settings. List order is study order. | A study *plan* (a computed decision) |
| **Domain / Subdomain** | Grouping of topics (`ai-engineering`, `inference-infra`, `software-engineering`; subdomains within). Also the note folder. | Reclaw's skill "domains" in cortex-prune |
| **Topic** | One curriculum entry (slug, title, outcome, prereqs, sources, gaps, position). | A Telegram topic or a research notebook |
| **Position** | 0-based index of a topic in study order. Prereqs always have a lower position. | — |
| **Master note** | The learning note for a topic at `<vault>/learning/curriculum/<domain>/<slug>.md`, in the authoring-guide format. | The older reference-style "agentic systems master note" |
| **Built** | A topic whose master note exists (valid or broken). | Read |
| **Lesson** | One `## Lesson N — …` section of a master note: a ~12-minute sitting with pretest questions. | A *session* (an agent conversation) |
| **Pretest** | The "guess first" questions opening a lesson, answered before reading. | Recall cards |
| **Recall card** (card) | A `> [!question]- cNN · LN · …` callout: question + reference answer, tagged with the lesson that unlocks it. Id `<slug>/cNN`. | Flashcards in other tools |
| **Unlock** | A card becomes schedulable when its lesson is read (`lesson-read` event). | — |
| **Study log** | The append-only JSONL of study events — the ONLY mutable study state. | Reclaw's activity store / skill-quality log |
| **Round** | One recall prompt: up to `roundSize` cards asked together, id `r-<UTC timestamp>`. | A BullMQ job or batch |
| **Pending** | A card asked in a round but not yet graded there; not re-asked within `pendingHours`. | Due |
| **Due** | FSRS due date has passed and the card is eligible. | Pending |
| **Grade** | `again` / `hard` / `good` / `easy` — the judgement of one answer. | A score or rating number |
| **Override** | Re-grading the same card in the same round; replaces the earlier grade (idempotent). | A second review |
| **Suspended** | A card excluded from rounds (e.g. ambiguous wording) until unsuspended. | Deleted |
| **Fully read** | Every lesson of a topic's note has been read. | Mastered |
| **Build buffer** | Built-but-not-fully-read topics kept ahead of the reader; the builder idles while ≥ `buildBuffer`. | — |
| **Feynman check** | Weekly explain-it-back on the weakest fully-read topic; logs the gaps found. | A recall round |
| **Correction** | A claim in an existing vault note/runbook/receipt found wrong while researching a master note; listed in the note and the corrections ledger. | An override |

## Scheduled skills (cron-driven jobs)

Code: `src/core/skill-config.ts` (parse), `src/core/types.ts` (SkillConfig),
`src/orchestration/scheduled-handler.ts`, `src/orchestration/script-skill.ts`,
`src/infra/script-workdir.ts`, `workspace/skills/*.yaml`.

| Term | Meaning | Not to be confused with |
|---|---|---|
| **Skill** | One YAML in `workspace/skills/`: name, optional cron `schedule` (null = on-demand only, `/run <id>`), permission profile, and a body. | A Claude Code "skill" or an agent persona |
| **Prompt body** | `promptTemplate:` — the skill runs as an agent subprocess (FR-007), with optional backend/model/fallback. | — |
| **Script body** | `script:` — the file name of a TypeScript module in the skills directory; the module exports `run(context)` and the service calls it in-process. No agent subprocess, no LLM, no quota. Loaded when reclaw starts; a new or renamed file waits for a restart (ADR 0032). | A bash script; a cron job outside reclaw |
| **Script context** | What `run` receives: `skillId`, `stateDir`, the skill's granted `env`, `now`. All I/O collaborators injected; the module's own logic imports pure functions from `src/core/`. | — |
| **Script state dir** | `~/.cache/reclaw/script-skills/<skill-id>/` — the script's persistent directory; reads resolve absent files to `undefined`, writes are atomic (temp + rename). | The workspace; a Redis store |
| **Script outcome** | `message` (delivered to every authorized user) or `silent` (nothing sent). A thrown or timed-out script fails the job and BullMQ retries it. | ALL_CLEAR (the prompt-body suppression sentinel a script never needs to emit) |

## Chat conversations (lineage + fallback)

Code: `src/core/session.ts`, `src/core/chat-conversation.ts`, `src/core/backend-fallback.ts`,
`src/orchestration/chat-handler.ts`, `src/infra/session-store.ts`. Flow: `docs/multi-turn-sessions.md`.
Decisions: `docs/adr/0011-conversation-lineage-generation-cas.md`, `docs/adr/0015-chat-backend-fallback.md`,
`docs/adr/0016-fallback-chains-and-failure-scope.md`.

| Term | Meaning | Not to be confused with |
|---|---|---|
| **Conversation lineage** | A chat's current `{generation, revision, backend, sessionId}` in Redis. Changed only by advance (`/new`, reply) and commit. | A session (the backend's own transcript) |
| **Generation** | The explicit-selection epoch: `/new` or replying to a mapped message advances it. | Revision |
| **Revision** | Orders successful session commits within one generation. | Generation |
| **Execution target** | The lineage a turn actually ran against — its ingress snapshot, or the current lineage when it rebased. Its generation, revision and backend are the commit's CAS coordinates. | The current lineage at commit time |
| **Target** (agent target) | A backend plus, on Claude, an optional model pin: what a run executes on. | An execution target (a lineage) |
| **Failure scope** | How far a failure reaches (`failureScope`): `task` (this run), `model` (this model refused) or `backend` (the whole backend: unreachable, limited, auth, billing, broken CLI). | The failure kind |
| **Cannot serve** | A failure with `model` or `backend` scope. The only trigger for any fallback. | A task failure (timeout, agent error) |
| **Fallback chain** | The ordered targets a run may move to when its target cannot serve; none repeats. A skill's `fallback:` or, for chat, `RECLAW_CHAT_FALLBACK`. | The `session-invalid` fresh retry on the same target |
| **Chat fallback** | Chat's fallback chain. On the conversation's own backend it resumes the session; on another it starts fresh, and its commit moves the lineage there until `/new`. | A skill's `fallback:` |
| **Fallback notice** | The `⚠️ Fallback: ran on <target> — <reason>` line above an answer the fallback produced. | A dead-letter message |

## Agent runs (process containment)

Code: `src/core/agent-containment.ts`, `src/infra/agent-backends/runner.ts`,
`scripts/verify-agent-containment.ts`. Decision: `docs/adr/0013-agent-run-containment.md`.
Host side: `~/.dotfiles/roles/reclaw/default.nix` (agents slice, worker caps).

| Term | Meaning | Not to be confused with |
|---|---|---|
| **Agent run** | One `claude -p` / `pi` / `agy -p` subprocess started by the runner for a chat turn, scheduled skill or research step, plus every process it starts. Identified by a run id (lowercase UUID). | A session (the conversation it resumes) or a BullMQ job (which may make several runs) |
| **Containment** | Where an agent run's process tree lives and how it is killed: `none` (signal the agent only) or `systemd-scope`. | The agent environment allowlist (what the run may *read*) |
| **Run scope** | The transient unit `reclaw-agent-<run id>.scope` holding one contained run. Bound to `reclaw.service`, capped by RuntimeMaxSec. | `reclaw.service` (the bot) |
| **Agents slice** | `reclaw-agents.slice`: parent of every run scope; owns the shared memory ceiling. | The service's own cgroup |
| **Teardown** | Ending a run's whole process tree: signal the agent, then `systemctl --user stop` its run scope. Done on timeout and on stdin/stdout failure; never after a normal finish, so background work survives the turn. | Killing the agent PID |

## Web readers (sandboxed runs)

Code: `src/core/agent-sandbox.ts`, `src/core/file-grants.ts`, `src/core/agent-login.ts`,
`src/core/public-address.ts`, `src/infra/agent-sandbox.ts`, `src/infra/egress-proxy.ts`.
Decision: `docs/adr/0017-web-reader-sandbox.md`.

| Term | Meaning | Not to be confused with |
|---|---|---|
| **Web reader** | A skill with `permissionProfile: web-reader`: it reads the open web, so its run is sandboxed. | A skill that calls one known API or feed from a script |
| **Sandbox** | The bubblewrap namespaces a web reader's run lives in: no privilege, no host files but its grants, no network but the egress proxy. Sits inside the run scope. | Containment (how the process tree is killed, not what it can reach) |
| **File grant** | One path in a skill's `files:`, readable or writable inside the sandbox. | An `environment` grant (a service secret) |
| **Egress proxy** | The sandbox's only way out: a per-run HTTP proxy that connects to public addresses on ports 80 and 443. | The host's network |
| **Run login** | The access token a sandboxed run is given, without the refresh token. | The host CLI's own login |

## Fugue reviews

Code: `src/core/fugue-review.ts`, `src/infra/{fugue-client,shown-reviews}.ts`,
`src/orchestration/fugue-reviews.ts`. Decision: `docs/adr/0027-fugue-reviews-in-the-chat.md`.

| Term | Meaning | Not to be confused with |
|---|---|---|
| **Review** | An output of a Fugue run that somebody has to approve or reject before the run goes on. | A learning review (FSRS) |
| **Opening** | Fugue's name for one review. A run that is sent back to its gate gets another opening. A decision names it. | The gate (`nodeId`), which stays the same |
| **Shown review** | A review with its messages in the chat, kept until its run has ended. | An open review: what Fugue lists as waiting |
| **Review token** | The random name of a shown review in its buttons. | `FUGUE_TOKEN`, the team's credential |
| **Round** | One pass: ask what is open, show what is new, bring the rest up to date. | A recall round (learning) |

## tmux in the chat (/tmux)

Code: `src/core/tmux-{screen,menu,pane,watch}.ts`, `src/infra/tmux.ts`, `src/orchestration/tmux-desk.ts`.
Decisions: `docs/adr/0033-tmux-in-the-chat.md`, `docs/adr/0036-agents-in-tmux-ask-in-the-chat.md`.

| Term | Meaning | Not to be confused with |
|---|---|---|
| **Pane** | One terminal inside a tmux window, with the program that runs in it now. | A window, which can have several |
| **Pane reference** | tmux's id of a pane together with the process that tmux started in it. It names one pane for good, not the agent that runs there. | The number in the overview, which counts anew each time |
| **Agent** | A program that can be written to: `claude`, `pi` or `agy` in a pane. | The agent that reclaw runs for a chat message |
| **Input box** | Where an agent takes text: empty, with something in it, in shell mode, or closed (a menu or a question takes the keys). | — |
| **Overview** | Every pane with its number and what it is at. | — |
| **Menu** | The numbered rows that an agent shows when it asks: a question, a permission, or a choice (any other menu). One row is marked, and Enter chooses it, except where rows are ticked. | The buttons under the message, which leave out what allows more than this once |
| **Own words** | An answer that is written into the last row of a question. | A message to the agent, which goes into its input box |
| **Ending** | The last paragraph of an agent's answer, once its turn is over. It can ask something in words. | A menu, where the agent stands still until it is answered |
| **Goes on by itself** | An agent whose turn is over, while an agent, a workflow, a monitor or a task that it started still runs. It counts as at work, unless it asks something. | Rests, which is waiting for the user |
| **Covered input** | The input box of an agent, when something was printed over it. Nobody can see what stands in it, so nothing is typed there. | A menu, which takes the place of the box |
| **Notice** | A message that nobody asked for: an agent waits for an answer, ends with a question, or is done after long work. | — |

## Mail search (/mail)

Code: `src/core/mail-{search,message,answer,text}.ts`, `src/core/mailbox.ts` (ports),
`src/infra/{gmail-client,gmail-login-store,isolated-model}.ts`, `src/orchestration/mail-handler.ts`.
Decision: `docs/adr/0018-mail-search-isolated-readers.md`.

| Term | Meaning | Not to be confused with |
|---|---|---|
| **Mail question** | What the user asked with `/mail` or by replying to a mail answer, plus up to two earlier questions of that thread. Never holds email text. | A chat message |
| **Planner** | The isolated model run that turns a mail question into a mail plan. Sees no email. | A study *plan* |
| **Mail plan** | Senders, words, dates and attachment filter, and whether it is about a bill, parsed. Code turns it into the Gmail queries. | The queries themselves |
| **Round** | Up to 8 emails read before checking for a verified finding. A question gets at most 40 emails. | Widening, which changes the search |
| **Widening** | One more search without dates and attachment filter, when the first gave no verified finding and read every match. | A retry |
| **Reader** | The isolated model run that sees one email and the question. | A web reader |
| **Finding** | What a reader says about its email: `irrelevant`, or an answer with a quote. Not trusted. | A verified finding |
| **Verified finding** | A finding whose quote is in the email. The only kind that is shown. It proves where the text came from, not that the email is honest. | A true answer |
| **Readable mail** | An email that passed the screening for login codes and password resets. The only kind a reader is given. | Any mail message |
| **Withheld** | An email that looks like a login code or password reset; no model reads it. | Irrelevant |
| **Isolated model** | A Claude run with no tools, MCP servers, hooks, settings, session or transcript, checked against the run's own startup report. | `allowedTools: []`, which still runs MCP servers and Cortex hooks |

## Bank data (accounts → local ledger)

Code: `src/core/{bank,bank-desk,bank-ports,spending-categories,spending,spending-summary,daily-spending,month-figures,week-figures,spending-notes,generated-notes-port}.ts`,
`src/infra/{enable-banking,bank-ledger,bank-ports,category-note,generated-notes}.ts`, `src/orchestration/{bank-desk,bank-sync,bank-summary,spending-notes}.ts`,
`scripts/bank.ts`, Telegram `/bank`, skills `bank-sync`, `bank-summary`, `daily-spending` and `spending-notes`.
Decisions: `docs/adr/0020-bank-data-synced-by-code.md`, `docs/adr/0021-spending-categories-in-the-vault.md`,
`docs/adr/0025-daily-spending-message.md`, `docs/adr/0029-spending-history-in-the-vault.md`,
`docs/adr/0035-weekly-goals-before-the-week-is-over.md`.

| Term | Meaning | Not to be confused with |
|---|---|---|
| **Consent** | What the user approved with MitID: one bank, its accounts, and an end date at most 180 days away. | A login; linking accounts in Enable Banking's control panel, which only says what the app may ask for |
| **Callback** | The address the browser ends on after the approval, with the code and the state. The user pastes it. | A web endpoint: nothing answers there |
| **Bank ledger** | The SQLite file with every booked transaction ever read. | The bank's own list, which is shorter |
| **Booked / pending** | Booked is final and kept. Pending is replaced at every sync; at Jyske it is mostly bills with a date to come. | — |
| **History due** | The account has a new consent and all its history must be read, not only the last days. | A failed sync |
| **Own transfer** | Money moved between two of the user's linked accounts, found by pairing equal amounts of one day. Neither spent nor earned. | A transfer to an account that is not linked, which counts as spent |
| **Withheld** | The text and sender of an incoming payment, which its sender wrote. Chat gets amount, date and account. | Mail that is withheld (login codes) |
| **Category** | One of a fixed list, such as groceries in shops. The category note says which payees belong to it. | The bank's own category (Jyske sends none) |
| **Category note** | The vault note with a heading per category and its payees. The only place that names the user's shops. | A file in this public repository |
| **Purchase** | One booked payment to a payee. Two on one day are two. | A shopping day: Jyske gives the day of booking, not always the day of the purchase |
| **Week** | Monday to Sunday by the day of purchase, read as what was booked from its Tuesday to the Monday after it. | The seven days of the Sunday food message, which end on that Sunday |
| **Weekly goals** | The food budget and the number of purchases in shops that the user wants a week to stay within. Set in the watchlist. | A limit: nothing is blocked |
| **Put aside** | Money sent to a payee under Savings. It left the linked accounts and is not spent. | Own transfer |
| **Newly booked** | Money out that the ledger first stored in the 24 hours up to 07:00, whatever day it was booked. | Yesterday's purchases: some are booked days later |
| **Spending notes** | The history in `<vault>/personal/spending/`: an overview and a note per month, made anew from the ledgers every morning. | The category note and the watchlist, which the user writes |
| **Left** | What the bank says is available on all covered accounts together, never more than what is booked: a credit limit is not the user's money. What is reserved is already off it. | Left of the weekly food budget |
| **Reserved** | Money held for card purchases that are not booked. Known as one sum, from two balances. | Pending rows, which are bills to come |

## Groceries (store accounts → local ledger)

Code: `src/core/{groceries,grocery-ports,nemlig,netto,coop,coop-receipt}.ts`,
`src/infra/{nemlig,netto,coop,store-request,stores,grocery-ledger}.ts`,
`src/orchestration/grocery-sync.ts`, `scripts/groceries.ts`, skill `grocery-sync`.
Decisions: `docs/adr/0022-nemlig-orders-read-as-the-website-does.md`,
`docs/adr/0023-netto-receipts-read-as-the-app-does.md`,
`docs/adr/0024-coop-receipts-read-as-the-app-does.md`.

| Term | Meaning | Not to be confused with |
|---|---|---|
| **Store** | A shop whose account can be read. nemlig.com, Netto and Coop (Kvickly, SuperBrugsen, Brugsen, 365discount). | A payee in the bank ledger |
| **Session** | What stands in for the password after a login: nemlig's cookies, Netto's refresh token, Coop's two tokens. The store replaces it while it is read. | A Claude, Pi or agy conversation session |
| **Receipt** | One charged purchase, delivered or carried home, with its product lines, as the store lists it. | A bank payment, which has only a shop and an amount |
| **Shelf (group)** | The store's own grouping of products, such as `Køl`. Netto and Coop name none, so each is one group. | A spending category, which the user decides |
| **Fees** | What of a receipt was no product: delivery, packaging, deposits, less any bonus. | — |

## Instagram ingest (posts → vault notes)

Code: `src/core/instagram-*.ts`, `src/orchestration/instagram-ingest.ts`,
`src/infra/{apify-instagram,instagram-media,instagram-vault,whisper-transcriber,tesseract-text-reader}.ts`,
`scripts/ig-ingest.ts` + `scripts/ig-transcribe.py`, skill `ig-ingest`.
Vault: `<vault>/media/instagram/<handle>/<shortcode>.md`, `<vault>/media/instagram/MOC.md`.

| Term | Meaning | Not to be confused with |
|---|---|---|
| **Target** | What the user asked to ingest: one *post* (reel, `/p/`, `/tv/`) or a whole *profile*. Parsed from a URL or `@handle`; tracking params are dropped. | A scraper input |
| **Post** | One Instagram media item as parsed from a scraper row: shortcode, owner, caption, alt text, `postedAt`, counts, and `media`. | An Apify dataset row (the wire shape) |
| **Media** | `video` (signed URLs + duration), `images` (the photo, or every carousel image, in order — at least one) or `no-media` (caption-only note). | The downloaded file |
| **Alt text** | Instagram's own description of what a post shows (the `alt` field), minus its "Photo by … on <date>." preamble. Absent on most reels. | On-screen text |
| **Shortcode** | The `CODE` in `/p/CODE/`; the note's filename. Branded, path-safe. | A post id |
| **Transcript** | Speech-to-text of a post: detected language + timestamped segments. Zero segments is legal (no speech, or no audio track). | The caption |
| **Screen text** (on-screen text) | Text burned into a video — titles, lists, overlays — read by OCR from sampled frames, each distinct line once at its first appearance. Burned-in subtitles that repeat the speech are counted, not listed. | The transcript; image text |
| **Image text** | Text read by OCR from each image of a photo post or carousel, numbered in post order. | Alt text |
| **Frame sampling** | One frame a second, thinned to at most 120 frames for long videos. | — |
| **Ingest** | One run: scrape → download → transcribe → read text → write, per post, sequentially. Idempotent: existing notes are skipped unless `--force`. `--no-screen-text` skips reading text. | A Telegram job |
| **Scratch media** | Throwaway video, audio or images downloaded only to transcribe or read; deleted right after. Audio only when text is not being read. | Video library |
| **Video library** | `~/downloads/instagram/<handle>/<shortcode>.mp4` — mp4s kept with `--video`. Deliberately outside the vault. | The vault |
| **Outcome** | Per-post result: `saved`, `skipped-existing`, or `failed` (stage `download`/`transcribe`/`read-text`/`write`). A failed post writes no note, so a re-run retries exactly it. | A job status |

## Roadmap relate (AI-engineering roadmap → our repos)

Code: `src/core/roadmap-relate.ts`, `src/infra/feed-fetcher.ts`, `scripts/roadmap-relate.ts`,
skills `roadmap-relate` (reads the sources, sandboxed) and `roadmap-mapping` (maps onto the repos, on the host). Vault: the AI engineering roadmap note under programming/ai/roadmap, its mapping
note and the @bashi_fuirkashi source note.

| Term | Meaning | Not to be confused with |
|---|---|---|
| **Roadmap** | The generic AI-engineering roadmap note: a hand-curated synthesis of many sources with a consensus marker per item. The only note that is mapped, and the one whose hash triggers a remap. | A source note |
| **Source** | One input to the roadmap: a curriculum, a job-posting analysis, a practitioner, or a social account. Has a key (CH, AG, BF, …) in the roadmap's Sources table. | A feed (one way some sources are read) |
| **Source note** | A note extracting one source in depth. Today only the @bashi_fuirkashi extract, which reels are folded into. | The roadmap |
| **Consensus** | How many *kinds* of source back an item: ●●● three or more, ●● two, ● one kind, ○ a single source. | Popularity or posting share |
| **Marked section** | The span between `<!-- roadmap-relate:<name>:start -->` and `:end -->` that the skill owns; everything outside is by hand. `reels` lives in the source note, `signals` in the roadmap, `ekg` in the event-knowledge-graph build plan, `inference` in the inference sources index. | A heading |
| **Signal** | A finding new to the roadmap, from a reel or a sweep, waiting in the `signals` section until a curator folds it into the body. | A reel finding (new to the source note only) |
| **Reel fold** | Reading up to 40 unfolded reels' transcripts and on-screen text into the source note's `reels` section. Recorded by `mark-folded`. | Ingest (which writes the reel notes) |
| **Source sweep** | Every third night (`SWEEP_AFTER_DAYS`, with a one-hour `SWEEP_TOLERANCE_MS`): reading what the source feeds published in the sweep window, plus targeted searches, into the owned sections. Recorded by `mark-swept`. | The tech digest (the same feed fetcher, a different purpose) |
| **Scope** | Which owned section a feed's items can feed: `roadmap`, `ekg` or `inference`. A feed can have several; the agent routes by scope and has a separate open budget for each. | A topic of the study curriculum |
| **Stale feed** | A feed that fetched fine but published nothing for 60 days (or ever). Reported in the sweep output so a dead feed does not thin the list silently. | A failed fetch (`errors`) |
| **Featured item** | A sweep item the daily tech digest already showed (`inDigest`); read last. | — |
| **Sweep window** | `[since, plan time)`: `since` is the last sweep's plan time, or 14 days back for the first. Consecutive windows leave no gap. | — |
| **Mapping** | The generated have / partial / missing note relating the roadmap to the repos at their default branch. Written by `roadmap-mapping`, recorded by `mark-mapped` with the roadmap hash and repo heads. | The hand-written gap analysis |

### Food prices (receipts + bank + shop prices → what to buy, and where)

Code: `src/core/{shop-prices,grocery-watchlist,household-supply,good-prices,shopping-trip,food-week,price-history}.ts`,
`src/infra/{prej,price-history,watchlist-note}.ts`, `src/orchestration/food-shopping.ts`,
skills `grocery-prices` (daily) and `food-week` (Sunday). Decision: `docs/adr/0026-food-prices-from-receipts.md`.

| Term | Meaning | Not to be confused with |
|---|---|---|
| **Watchlist** | The vault note with the shops the user goes to, the followed products and the weekly goals. | The category note, which sorts payees |
| **Followed product** | One thing the user buys, with its numbers at the price service and its names on receipts. | A receipt line |
| **Shop** | A chain whose prices are read, such as Rema 1000. | A store, whose account is read. Netto and nemlig.com are both |
| **Usual price** | The median of the last ten purchases, a piece. For what was never bought: what shops ask without an offer. | The price before an offer that a flyer claims |
| **Good price** | A fifth and two kroner a piece below the usual price, today, in a shop of the note. | An offer, which may be dearer than usual |
| **Running low** | Used up within a week at the usual pace, by the receipts. | A stock: nobody counts what is left |
| **Trip** | The one shop, or two, for what is running low. | A purchase in the bank ledger |

### Food plan (recipes of nemlig.com and four sites → a filled basket)

Code: `src/core/{meals,food-plan,running-low,food-plan-note,food-request,food-answer,ingredients,recipe-page,recipe-sites,nemlig-meals,dish-history}.ts`,
`src/infra/{nemlig-meals,recipe-sites,dish-history,food-plan-note,food-ports}.ts`,
`src/orchestration/{food-plan,site-recipes,food-desk}.ts`, `scripts/meals.ts`, the bot's `/food`, skill `food-plan` (Thursday). Decisions: `docs/adr/0030-food-plan-and-the-nemlig-basket.md`,
`docs/adr/0034-what-runs-low-in-the-nemlig-order.md`.

| Term | Meaning | Not to be confused with |
|---|---|---|
| **Dish** | What can be chosen, by its number at the store or the address of its page. | A recipe, which is a dish with its products for a number of portions |
| **Rotation** | The order in which dishes are offered: new each week, those had lately last. | — |
| **Offer** | A dish in a food message with its sign (`1`, `B`), which a reply chooses. | A good price at a shop |
| **Site** | One of the four recipe sites whose pages are read. | The store, which is nemlig.com |
| **Needed** | What a line of a page asks for: a name and a measure, before a product is chosen. | An ingredient, which has the products to choose from |
| **Packs** | How many of a product a recipe needs. | Portions, which is how many dinners it gives |
| **At home** | Not bought, because it probably is: salt, spices and what the note lists. Always named. | Left out, which the user asked for |
| **Beside** | Bought in the same order and not for a dish: what runs low. | Buy also, an ingredient that was taken to be at home |
| **Fill** | Make sure the basket has at least what was chosen. A repeat adds nothing. | An order, which only the user places |
| **Yours** | Named and not bought, for the user to decide: optional, or a wine. | At home, which is probably there |
| **Short** | What the basket has less of than was asked for, after filling. | Unavailable, which the store had none of beforehand |
