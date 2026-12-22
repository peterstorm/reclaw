#!/usr/bin/env bun

/**
 * roadmap-relate (I/O shell) — bookkeeping for two skills: `roadmap-relate` keeps the generic
 * AI-engineering roadmap current from its sources, in the web-reader sandbox; `roadmap-mapping`
 * maps it onto our repos afterwards, on the host.
 * Every decision is `src/core/roadmap-relate.ts`; this file gathers facts and persists state.
 *
 *   bun scripts/roadmap-relate.ts plan                decide what this run folds and sweeps (JSON)
 *   bun scripts/roadmap-relate.ts digest CODE...      what those reels add beyond their captions
 *   bun scripts/roadmap-relate.ts mark-folded CODE... record reels as folded
 *   bun scripts/roadmap-relate.ts sources SINCE       what the source feeds published since SINCE, with each
 *        item's scopes (roadmap|ekg|inference) and whether the daily digest already showed it, plus
 *        the feeds that have gone quiet (`stale`) and the ones that failed (`errors`)
 *   bun scripts/roadmap-relate.ts mark-swept          record the sweep (as of the last plan)
 *   bun scripts/roadmap-relate.ts mapping-plan        fetch repos, decide whether to redo the mapping (JSON)
 *   bun scripts/roadmap-relate.ts mark-mapped         record the mapping (heads from the last mapping-plan)
 *   bun scripts/roadmap-relate.ts set-section reels|signals|ekg|inference FILE
 *        replace a skill-owned section (between its markers) with FILE's contents:
 *        `reels` in the bashi_fuirkashi source note, `signals` in the roadmap, `ekg` in the
 *        event-knowledge-graph build plan, `inference` in the inference sources index
 *
 * Repos are read at their default branch (`origin/HEAD`) after a best-effort `git fetch`; the
 * script never checks out, stashes or resets — other sessions work in those checkouts.
 *
 * Env: RECLAW_VAULT_ROOT (default ~/dev/notes/remotevault),
 *      RECLAW_ROADMAP_STATE (default ~/.cache/reclaw/roadmap-relate.json).
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { selectRecentUnseen, sortNewestFirst } from '../src/core/feed-parser.js';
import {
  EMPTY_STATE,
  type MappingFacts,
  type MarkedSection,
  type Reel,
  type RelateState,
  type RepoHead,
  type SourceFacts,
  flagFeatured,
  markFolded,
  markMapped,
  markSwept,
  parseMappingFacts,
  parseRelateState,
  parseSourceFacts,
  planMapping,
  planSources,
  replaceSection,
  staleFeeds,
} from '../src/core/roadmap-relate.js';
import type { Result } from '../src/core/types.js';
import { type Feed, fetchFeeds } from '../src/infra/feed-fetcher.js';

const run = promisify(execFile);

const VAULT = process.env.RECLAW_VAULT_ROOT ?? join(homedir(), 'dev/notes/remotevault');
const STATE_FILE =
  process.env.RECLAW_ROADMAP_STATE ?? join(homedir(), '.cache/reclaw/roadmap-relate.json');
const PLAN_FILE = STATE_FILE.replace(/\.json$/, '-plan.json');
const MAPPING_PLAN_FILE = STATE_FILE.replace(/\.json$/, '-mapping-plan.json');

/** The generic roadmap: what is mapped onto the repos, and whose hash triggers a remap. */
const ROADMAP_NOTE = 'programming/ai/roadmap/ai-engineering-roadmap.md';
/** One source of the roadmap: the @bashi_fuirkashi extract, which the reels are folded into. */
const REEL_NOTE = 'programming/ai/roadmap/bashi-fuirkashi-ai-engineering-roadmap.md';
const MAPPING_NOTE = 'programming/ai/roadmap/ai-engineering-roadmap-vs-our-repos.md';
const REELS_DIR = 'media/instagram/bashi_fuirkashi';
/** The event-knowledge-graph build plan and the inference sources index also own a signals section each. */
const EKG_NOTE = 'reclaw/architecture/event-knowledge-graph-build-plan-clipper-reference.md';
const INFERENCE_NOTE = 'homelab/ai-workstation/sources/inference-sources-index.md';
/** Links the daily tech digest already showed the user (written by scripts/fetch-feeds.ts --mark). */
const DIGEST_SEEN_FILE = join(homedir(), '.cache/reclaw/tech-digest-seen.txt');

/** The sections this skill owns; everything outside their markers is hand-curated. */
type SectionName = 'reels' | 'signals' | 'ekg' | 'inference';
const SECTIONS: Readonly<Record<SectionName, MarkedSection & { note: string }>> = {
  reels: {
    note: REEL_NOTE,
    start: '<!-- roadmap-relate:reels:start -->',
    end: '<!-- roadmap-relate:reels:end -->',
  },
  signals: {
    note: ROADMAP_NOTE,
    start: '<!-- roadmap-relate:signals:start -->',
    end: '<!-- roadmap-relate:signals:end -->',
  },
  ekg: {
    note: EKG_NOTE,
    start: '<!-- roadmap-relate:ekg:start -->',
    end: '<!-- roadmap-relate:ekg:end -->',
  },
  inference: {
    note: INFERENCE_NOTE,
    start: '<!-- roadmap-relate:inference:start -->',
    end: '<!-- roadmap-relate:inference:end -->',
  },
};
const isSectionName = (name: string | undefined): name is SectionName =>
  name !== undefined && Object.hasOwn(SECTIONS, name);

/**
 * Which note a feed's findings can land in. `roadmap` is the generic AI-engineering roadmap;
 * `ekg` is the event-knowledge-graph build plan (retrieval, graphs, memory, the Microsoft agent
 * platform, privacy and access control); `inference` is the AI workstation's sources index
 * (engines, kernels, drivers, serving papers). A feed can serve several.
 */
type Scope = 'roadmap' | 'ekg' | 'inference';
type SourceFeed = Feed & Readonly<{ scopes: readonly Scope[] }>;
const R: readonly Scope[] = ['roadmap'];
const RE: readonly Scope[] = ['roadmap', 'ekg'];
const I: readonly Scope[] = ['inference'];

/** The roadmap's sources that publish feeds (each verified to serve one; the later groups on 2026-12-08). */
const SOURCE_FEEDS: readonly SourceFeed[] = [
  // Core role: evals, RAG, production, the market.
  { source: 'Hamel Husain', url: 'https://hamel.dev/index.xml', scopes: R },
  { source: 'Eugene Yan', url: 'https://eugeneyan.com/rss/', scopes: R },
  { source: 'Chip Huyen', url: 'https://huyenchip.com/feed.xml', scopes: R },
  { source: 'Alexey Grigorev (AI Shipping)', url: 'https://aishippingblog.com/feed', scopes: R },
  { source: 'DataTalks.Club', url: 'https://datatalks.club/feed.xml', scopes: R },
  { source: 'Jason Liu', url: 'https://jxnl.co/feed_rss_created.xml', scopes: RE },
  { source: 'Latent Space', url: 'https://www.latent.space/feed', scopes: R },
  { source: 'Simon Willison', url: 'https://simonwillison.net/atom/everything/', scopes: RE },
  // Harness engineering and agentic coding. Anthropic publishes no feeds; these are a public
  // third-party mirror (Olshansk/rss-feeds). Three feeds hang on that one repo: the sweep's
  // `stale` list is what notices if it stops updating.
  {
    source: 'Anthropic Engineering (mirror)',
    url: 'https://raw.githubusercontent.com/Olshansk/rss-feeds/main/feeds/feed_anthropic_engineering.xml',
    scopes: R,
  },
  { source: 'Martin Fowler', url: 'https://martinfowler.com/feed.atom', scopes: R },
  // Memory (Letta and Mem0 publish no feed; Zep is a vendor).
  { source: 'Zep', url: 'https://www.getzep.com/blog/rss.xml', scopes: RE },
  { source: 'Lilian Weng', url: 'https://lilianweng.github.io/index.xml', scopes: R },
  // Self-improvement, AI R&D automation, measurement.
  { source: 'METR', url: 'https://metr.org/feed.xml', scopes: R },
  { source: 'Epoch AI', url: 'https://epoch.ai/atom.xml', scopes: R },
  { source: 'AI Futures Project', url: 'https://blog.aifutures.org/feed', scopes: R },
  // Reasoning and post-training.
  { source: 'Interconnects (Nathan Lambert)', url: 'https://www.interconnects.ai/feed', scopes: R },
  { source: 'Sebastian Raschka', url: 'https://magazine.sebastianraschka.com/feed', scopes: R },
  // Security and protocols.
  { source: 'OWASP GenAI', url: 'https://genai.owasp.org/feed/', scopes: RE },
  { source: 'MCP blog', url: 'https://blog.modelcontextprotocol.io/index.xml', scopes: RE },
  { source: 'Trail of Bits', url: 'https://blog.trailofbits.com/feed/', scopes: R },
  // Retrieval, knowledge graphs and agent memory (the EKG / GraphRAG line of work). GitHub
  // release feeds are reliable and carry version-level changes the blogs miss.
  {
    source: 'Graphiti releases',
    url: 'https://github.com/getzep/graphiti/releases.atom',
    scopes: RE,
  },
  {
    source: 'LightRAG releases',
    url: 'https://github.com/HKUDS/LightRAG/releases.atom',
    scopes: RE,
  },
  {
    source: 'Microsoft Research',
    url: 'https://www.microsoft.com/en-us/research/feed/',
    scopes: RE,
  },
  { source: 'Weaviate blog', url: 'https://weaviate.io/blog/rss.xml', scopes: RE },
  // The Microsoft agent platform: Graph and Teams surface, Foundry, the Agents SDK (enterprise reclaw).
  {
    source: 'Microsoft 365 Dev blog',
    url: 'https://devblogs.microsoft.com/microsoft365dev/feed/',
    scopes: ['ekg'],
  },
  {
    source: 'Foundry devblog',
    url: 'https://devblogs.microsoft.com/foundry/feed/',
    scopes: ['ekg'],
  },
  {
    source: 'M365 Agents SDK releases',
    url: 'https://github.com/microsoft/Agents-for-js/releases.atom',
    scopes: ['ekg'],
  },
  // Frontier labs (Anthropic: the mirror above).
  {
    source: 'Anthropic news (mirror)',
    url: 'https://raw.githubusercontent.com/Olshansk/rss-feeds/main/feeds/feed_anthropic_news.xml',
    scopes: R,
  },
  {
    source: 'Anthropic research (mirror)',
    url: 'https://raw.githubusercontent.com/Olshansk/rss-feeds/main/feeds/feed_anthropic_research.xml',
    scopes: R,
  },
  { source: 'Google DeepMind', url: 'https://deepmind.google/blog/rss.xml', scopes: R },
  { source: 'Hugging Face blog', url: 'https://huggingface.co/blog/feed.xml', scopes: R },
  { source: 'Import AI', url: 'https://importai.substack.com/feed', scopes: R },
  // Papers: newest arXiv submissions for the topics the notes track, as Atom queries. Keep each
  // query narrow: one broad category is hundreds of papers a day.
  {
    source: 'arXiv: knowledge graphs, RAG, agent memory',
    url: 'https://export.arxiv.org/api/query?search_query=all:%22knowledge+graph%22+AND+(all:agent+OR+all:RAG+OR+all:memory)&sortBy=submittedDate&sortOrder=descending&max_results=15',
    scopes: RE,
  },
  {
    source: 'arXiv: LLM judges and agent evaluation',
    url: 'https://export.arxiv.org/api/query?search_query=(all:%22LLM+judge%22+OR+all:%22agent+evaluation%22+OR+all:%22RAG+evaluation%22)&sortBy=submittedDate&sortOrder=descending&max_results=15',
    scopes: RE,
  },
  {
    source: 'arXiv: prompt injection defenses',
    url: 'https://export.arxiv.org/api/query?search_query=all:%22prompt+injection%22+AND+(all:agent+OR+all:defense)&sortBy=submittedDate&sortOrder=descending&max_results=15',
    scopes: RE,
  },
  {
    source: 'arXiv: agent harnesses and long-horizon agents',
    url: 'https://export.arxiv.org/api/query?search_query=(all:%22coding+agent%22+OR+all:%22agent+harness%22+OR+all:%22long-horizon+agent%22)&sortBy=submittedDate&sortOrder=descending&max_results=15',
    scopes: R,
  },
  // Inference upstreams the AI workstation pins or watches (the sources index, 2026-11-28).
  // Release feeds where the project tags releases; commit feeds for the repos that do not.
  { source: 'vLLM releases', url: 'https://github.com/vllm-project/vllm/releases.atom', scopes: I },
  {
    source: 'SGLang releases',
    url: 'https://github.com/sgl-project/sglang/releases.atom',
    scopes: I,
  },
  {
    source: 'NVIDIA hyperflare-inference releases',
    url: 'https://github.com/NVIDIA/hyperflare-inference/releases.atom',
    scopes: I,
  },
  {
    source: 'hyperflare-recipes commits',
    url: 'https://github.com/local-inference-lab/hyperflare-recipes/commits/main.atom',
    scopes: I,
  },
  {
    source: 'local-inference-lab flashinfer commits',
    url: 'https://github.com/local-inference-lab/flashinfer/commits/main.atom',
    scopes: I,
  },
  {
    source: 'FlashInfer releases',
    url: 'https://github.com/flashinfer-ai/flashinfer/releases.atom',
    scopes: I,
  },
  {
    source: 'antirez/ds4 commits',
    url: 'https://github.com/antirez/ds4/commits/main.atom',
    scopes: I,
  },
  {
    source: 'project-maya commits',
    url: 'https://github.com/mw00/project-maya/commits/main.atom',
    scopes: I,
  },
  {
    source: 'vLLM recipes commits',
    url: 'https://github.com/vllm-project/recipes/commits/main.atom',
    scopes: I,
  },
  {
    source: 'xgrammar releases',
    url: 'https://github.com/mlc-ai/xgrammar/releases.atom',
    scopes: I,
  },
  {
    source: 'NVIDIA open-gpu-kernel-modules releases',
    url: 'https://github.com/NVIDIA/open-gpu-kernel-modules/releases.atom',
    scopes: I,
  },
  {
    source: 'arXiv: speculative decoding and MoE serving',
    url: 'https://export.arxiv.org/api/query?search_query=(all:%22speculative+decoding%22+OR+all:%22MoE+inference%22+OR+all:%22KV+cache%22)+AND+(all:serving+OR+all:throughput)&sortBy=submittedDate&sortOrder=descending&max_results=15',
    scopes: I,
  },
];
const SOURCE_ITEMS_PER_FEED = 12;
/** Commit feeds of busy repos are mostly noise at 12; six keeps the sweep's output readable. */
const INFERENCE_ITEMS_PER_FEED = 6;
const itemsPerFeed = (source: string): number =>
  SOURCE_FEEDS.find((f) => f.source === source)?.scopes.every((s) => s === 'inference')
    ? INFERENCE_ITEMS_PER_FEED
    : SOURCE_ITEMS_PER_FEED;

/** The repos the roadmap is related to. */
const REPOS: readonly Readonly<{ name: string; path: string; what: string }>[] = [
  { name: 'loom', path: '~/dev/claude-plugins/loom', what: 'AI-assisted delivery harness' },
  { name: 'fugue', path: '~/dev/agentic/fugue', what: 'durable agent/workflow runtime' },
  { name: 'reclaw', path: '~/dev/claude-plugins/reclaw', what: 'personal assistant service' },
  { name: 'chatbot', path: '~/dev/web/chatbot', what: 'multi-tenant SMB chatbot product' },
  { name: 'cortex', path: '~/dev/claude-plugins/cortex', what: 'retrieval/memory plugin' },
  {
    name: 'ds4-native',
    path: '~/dev/ds4-native',
    what: 'native-precision DeepSeek-V4.1-Flash inference engine (CUDA, 2× RTX PRO 6000)',
  },
];

const expand = (p: string) => p.replace(/^~/, homedir());
const say = (value: unknown) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
function fail(message: string): never {
  process.stderr.write(`roadmap-relate: ${message}\n`);
  process.exit(1);
}

// ─── Facts ────────────────────────────────────────────────────────────────────

const git = async (repo: string, args: readonly string[]) =>
  (
    await run('git', ['-C', repo, ...args], {
      timeout: 90_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    })
  ).stdout.trim();

type RepoReport = RepoHead &
  Readonly<{
    path: string;
    what: string;
    ref: string;
    committedAt: string | null;
    fetchError: string | null;
  }>;

async function repoHead(repo: (typeof REPOS)[number], fetch: boolean): Promise<RepoReport> {
  const path = expand(repo.path);
  let fetchError: string | null = null;
  if (fetch) {
    try {
      await git(path, ['fetch', '--quiet', 'origin']);
    } catch (e) {
      fetchError = (e instanceof Error ? e.message : String(e)).split('\n')[0] ?? 'fetch failed';
    }
  }
  try {
    const ref = await git(path, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).catch(
      () => 'origin/main',
    );
    const [sha, committedAt] = (await git(path, ['log', '-1', '--format=%H %cI', ref])).split(' ');
    return {
      name: repo.name,
      path,
      what: repo.what,
      ref,
      sha: sha ?? null,
      committedAt: committedAt ?? null,
      fetchError,
    };
  } catch (e) {
    const reason = (e instanceof Error ? e.message : String(e)).split('\n')[0];
    return {
      name: repo.name,
      path,
      what: repo.what,
      ref: '?',
      sha: null,
      committedAt: null,
      fetchError: fetchError ?? reason ?? 'unreadable',
    };
  }
}

const frontmatterField = (text: string, field: string): string | null =>
  text.match(new RegExp(`^${field}:\\s*"?([^"\\n]+)"?\\s*$`, 'm'))?.[1]?.trim() ?? null;

async function reels(): Promise<readonly Reel[]> {
  const dir = join(VAULT, REELS_DIR);
  const files = (await fs.readdir(dir).catch(() => [])).filter((f) => f.endsWith('.md'));
  const found = await Promise.all(
    files.map(async (f) => {
      const text = await fs.readFile(join(dir, f), 'utf8');
      const shortCode = frontmatterField(text, 'shortcode');
      const postedAt = frontmatterField(text, 'posted');
      return shortCode !== null && postedAt !== null ? [{ shortCode, postedAt }] : [];
    }),
  );
  return found.flat();
}

const roadmapHash = async () =>
  createHash('sha256')
    .update(await fs.readFile(join(VAULT, ROADMAP_NOTE)))
    .digest('hex')
    .slice(0, 16);

async function loadState(): Promise<RelateState> {
  const text = await fs.readFile(STATE_FILE, 'utf8').catch(() => null);
  if (text === null) return EMPTY_STATE;
  const raw: unknown = JSON.parse(text);
  const parsed = parseRelateState(raw);
  if (!parsed.ok) fail(parsed.error);
  return parsed.value;
}

/** The facts the last `plan` or `mapping-plan` saved; the mark-* commands record against them. */
async function plannedFacts<T>(
  file: string,
  parse: (raw: unknown) => Result<T, string>,
): Promise<T> {
  const planned = await fs
    .readFile(file, 'utf8')
    .catch(() => fail('no plan to mark; run plan first'));
  const raw: unknown = JSON.parse(planned);
  const facts = parse(raw);
  if (!facts.ok) fail(facts.error);
  return facts.value;
}

async function writeAtomically(file: string, text: string) {
  await fs.mkdir(dirname(file), { recursive: true });
  await fs.writeFile(`${file}.tmp`, text);
  try {
    await fs.rename(`${file}.tmp`, file);
  } catch (e) {
    // A file granted to the sandbox is a mount point: it can be written, not replaced.
    if (!(e instanceof Error && 'code' in e && e.code === 'EBUSY')) throw e;
    await fs.writeFile(file, text);
    await fs.rm(`${file}.tmp`, { force: true });
  }
}

const save = (file: string, value: unknown) =>
  writeAtomically(file, `${JSON.stringify(value, null, 2)}\n`);

// ─── Digest: what a reel says beyond its caption ──────────────────────────────

const DIGEST_SECTIONS = ['Alt text', 'Transcript', 'On-screen text', 'Text in images'];
const DIGEST_MAX_CHARS = 3500;

function digestOf(shortCode: string, text: string): string {
  const title = frontmatterField(text, 'title') ?? shortCode;
  const posted = frontmatterField(text, 'posted')?.slice(0, 10) ?? '?';
  const sections = text.split(/^## /m).slice(1);
  const kept = sections
    .filter((s) => DIGEST_SECTIONS.some((name) => s.startsWith(`${name}\n`)))
    .map((s) => `## ${s.trim()}`)
    .join('\n\n');
  const body =
    kept.length > DIGEST_MAX_CHARS ? `${kept.slice(0, DIGEST_MAX_CHARS)}\n…(truncated)` : kept;
  return `### ${shortCode} · ${posted} · ${title}\n\n${body || '_(no transcript or text)_'}\n`;
}

// ─── Commands ─────────────────────────────────────────────────────────────────

const [command, ...rest] = process.argv.slice(2);

if (command === 'plan') {
  const [state, found] = await Promise.all([loadState(), reels()]);
  const facts: SourceFacts = { now: new Date().toISOString(), reels: found };
  await save(PLAN_FILE, facts);
  say({
    plan: planSources(state, facts),
    roadmapNote: join(VAULT, ROADMAP_NOTE),
    reelNote: join(VAULT, REEL_NOTE),
    ekgNote: join(VAULT, EKG_NOTE),
    inferenceNote: join(VAULT, INFERENCE_NOTE),
    reelsDir: join(VAULT, REELS_DIR),
    reelsTotal: found.length,
    foldedTotal: state.foldedReels.length,
    lastSwept: state.swept,
  });
} else if (command === 'mapping-plan') {
  const [state, found, hash, repos] = await Promise.all([
    loadState(),
    reels(),
    roadmapHash(),
    Promise.all(REPOS.map((r) => repoHead(r, true))),
  ]);
  const facts: MappingFacts = {
    now: new Date().toISOString(),
    reels: found,
    roadmapHash: hash,
    repos: repos.map(({ name, sha }) => ({ name, sha })),
  };
  await save(MAPPING_PLAN_FILE, facts);
  say({
    remap: planMapping(state, facts),
    repos,
    roadmapNote: join(VAULT, ROADMAP_NOTE),
    mappingNote: join(VAULT, MAPPING_NOTE),
  });
} else if (command === 'digest') {
  if (rest.length === 0) fail('digest needs shortcodes');
  for (const code of rest) {
    const text = await fs.readFile(join(VAULT, REELS_DIR, `${code}.md`), 'utf8').catch(() => null);
    process.stdout.write(
      text === null ? `### ${code}\n\n_(note missing)_\n\n` : `${digestOf(code, text)}\n`,
    );
  }
} else if (command === 'mark-folded') {
  if (rest.length === 0) fail('mark-folded needs shortcodes');
  const state = await loadState();
  const next = markFolded(state, rest);
  await save(STATE_FILE, next);
  say({
    folded: next.foldedReels.length,
    added: next.foldedReels.length - state.foldedReels.length,
  });
} else if (command === 'sources') {
  const [since] = rest;
  const cutoffMs = Date.parse(since ?? '');
  if (Number.isNaN(cutoffMs)) fail('sources needs an ISO timestamp (plan.sweep.since)');
  const results = await fetchFeeds(SOURCE_FEEDS, {
    timeoutMs: 25_000,
    userAgent: 'reclaw-roadmap-relate/1.0',
  });
  // An undated item would come back every sweep; a sweep reads dated posts only.
  const selected = sortNewestFirst(
    results.flatMap(({ feed, items: fetched }) =>
      selectRecentUnseen(
        fetched.filter((i) => i.date !== null),
        { cutoffMs, seen: new Set(), maxPerFeed: itemsPerFeed(feed.source) },
      ),
    ),
  );
  const scopesOf = new Map(SOURCE_FEEDS.map((f) => [f.source, f.scopes]));
  const featured = (await fs.readFile(DIGEST_SEEN_FILE, 'utf8').catch(() => ''))
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const items = flagFeatured(
    selected.map((i) => ({ ...i, scopes: scopesOf.get(i.source) ?? [] })),
    featured,
  );
  const newest = (fetched: readonly { date: string | null }[]) =>
    fetched.reduce<string | null>(
      (best, { date }) => (date !== null && (best === null || date > best) ? date : best),
      null,
    );
  say({
    since,
    count: items.length,
    errors: results.flatMap(({ feed, error }) =>
      error === null ? [] : [{ source: feed.source, error }],
    ),
    // A feed that fetched fine but has gone quiet (or serves nothing) is dead or abandoned; the
    // agent names it in its report so the list gets fixed instead of silently thinning.
    stale: staleFeeds(
      results
        .filter(({ error }) => error === null)
        .map(({ feed, items: fetched }) => ({ source: feed.source, newest: newest(fetched) })),
      new Date().toISOString(),
    ),
    items,
  });
} else if (command === 'mark-swept') {
  const next = markSwept(await loadState(), await plannedFacts(PLAN_FILE, parseSourceFacts));
  await save(STATE_FILE, next);
  say({ swept: next.swept });
} else if (command === 'mark-mapped') {
  const facts = await plannedFacts(MAPPING_PLAN_FILE, parseMappingFacts);
  // The mapping was made from the roadmap as it is now,
  // against the repo heads the plan fetched.
  const next = markMapped(await loadState(), { ...facts, roadmapHash: await roadmapHash() });
  await save(STATE_FILE, next);
  say({ mapped: next.mapped });
} else if (command === 'set-section') {
  const [name, file] = rest;
  if (!isSectionName(name)) fail('set-section needs reels|signals|ekg|inference FILE');
  if (file === undefined) fail('set-section needs a file');
  const section = SECTIONS[name];
  const path = join(VAULT, section.note);
  const updated = replaceSection(
    await fs.readFile(path, 'utf8'),
    section,
    await fs.readFile(file, 'utf8'),
  );
  if (!updated.ok) fail(`${section.note}: ${updated.error}`);
  await writeAtomically(path, updated.value);
  say({ section: name, note: section.note });
} else {
  fail(
    'usage: roadmap-relate.ts plan | mapping-plan | digest CODE... | mark-folded CODE... | sources SINCE | mark-swept | mark-mapped | set-section reels|signals|ekg|inference FILE',
  );
}
