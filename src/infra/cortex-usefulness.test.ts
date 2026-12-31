import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { mangleCwd, manglePiCwd } from './cortex-extract.js';
import { runCortexUsefulness } from './cortex-usefulness.js';
const SUMMARY_CLAUDE = 'Alpha beta gamma delta epsilon';
const SUMMARY_GLOBAL = 'Zeta eta theta iota kappa';

const RECALL = (summary: string): string =>
  [
    '<!-- CORTEX_RECALL_START -->',
    '## Prompt-Relevant Memories',
    `- [gotcha] ${summary}`,
    '<!-- CORTEX_RECALL_END -->',
  ].join('\n');

const jsonl = (records: readonly unknown[]): string =>
  records.map((record) => JSON.stringify(record)).join('\n');

const claudeRecallAndAssistant = (summary: string): readonly unknown[] => [
  {
    type: 'attachment',
    attachment: { hookEvent: 'UserPromptSubmit', content: RECALL(summary) },
  },
  { type: 'assistant', message: { content: [{ type: 'text', text: summary }] } },
];

const piRecallAndAssistant = (summary: string): readonly unknown[] => [
  { type: 'custom_message', customType: 'cortex-memory', content: RECALL(summary) },
  {
    type: 'message',
    message: { role: 'assistant', content: [{ type: 'text', text: summary }] },
  },
];

const agyRecallAndAssistant = (summary: string): readonly unknown[] => [
  { source: 'SYSTEM_SDK', type: 'SYSTEM_MESSAGE', content: RECALL(summary) },
  { type: 'PLANNER_RESPONSE', content: summary },
];

const MEMORIES_SCHEMA = `
CREATE TABLE memories (
  id TEXT PRIMARY KEY,
  summary TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  access_count INTEGER NOT NULL DEFAULT 0,
  last_accessed_at TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT ''
)`;

type MemorySeed = Readonly<{
  id: string;
  summary: string;
  status?: string;
  accessCount?: number;
}>;

const createMemoryDb = (path: string, rows: readonly MemorySeed[]): void => {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec(MEMORIES_SCHEMA);
    const insert = db.prepare(
      `INSERT INTO memories
        (id, summary, status, access_count, last_accessed_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const row of rows) {
      insert.run(row.id, row.summary, row.status ?? 'active', row.accessCount ?? 0, 'old', 'old');
    }
  } finally {
    db.close();
  }
};

const STORED_MEMORY_SCHEMA = z.object({
  summary: z.string(),
  status: z.string(),
  access_count: z.number(),
  last_accessed_at: z.string(),
  updated_at: z.string(),
});

const readMemory = (path: string, id: string): z.output<typeof STORED_MEMORY_SCHEMA> => {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return STORED_MEMORY_SCHEMA.parse(
      db
        .prepare(
          'SELECT summary, status, access_count, last_accessed_at, updated_at FROM memories WHERE id = ?',
        )
        .get(id),
    );
  } finally {
    db.close();
  }
};

type AgyRow = Readonly<{
  id: string;
  workspaceUris: string;
  agentName: string;
  lastModified: string;
}>;

const createAgyIndex = (agyRoot: string, rows: readonly AgyRow[]): void => {
  mkdirSync(agyRoot, { recursive: true });
  const db = new DatabaseSync(join(agyRoot, 'conversation_summaries.db'));
  try {
    db.exec(`CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      workspace_uris TEXT NOT NULL,
      agent_name TEXT NOT NULL,
      last_modified_time TEXT NOT NULL
    )`);
    const insert = db.prepare(
      `INSERT INTO conversation_summaries
        (conversation_id, workspace_uris, agent_name, last_modified_time)
       VALUES (?, ?, ?, ?)`,
    );
    for (const row of rows) {
      insert.run(row.id, row.workspaceUris, row.agentName, row.lastModified);
    }
  } finally {
    db.close();
  }
};

const writeTranscript = (path: string, content: string, mtimeMs: number): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  const mtime = new Date(mtimeMs);
  utimesSync(path, mtime, mtime);
};

const writeAgyTranscript = (agyRoot: string, id: string, lines: readonly unknown[]): void => {
  const path = join(agyRoot, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, jsonl(lines));
};

type Paths = Readonly<{
  root: string;
  workspacePath: string;
  homeDir: string;
  xdgDataHome: string;
  agyRoot: string;
}>;

describe('runCortexUsefulness', () => {
  let paths: Paths;

  beforeEach(() => {
    const root = mkdtempSync(join(tmpdir(), 'cortex-usefulness-'));
    const workspacePath = join(root, 'workspace');
    const homeDir = join(root, 'home');
    paths = {
      root,
      workspacePath,
      homeDir,
      xdgDataHome: join(root, 'xdg'),
      agyRoot: join(homeDir, '.gemini', 'antigravity-cli'),
    };
    mkdirSync(workspacePath, { recursive: true });
    mkdirSync(homeDir, { recursive: true });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(paths.root, { recursive: true, force: true });
  });

  const runAt = (at: Date) =>
    runCortexUsefulness({
      workspacePath: paths.workspacePath,
      homeDir: paths.homeDir,
      xdgDataHome: paths.xdgDataHome,
      agyRoot: paths.agyRoot,
      now: () => at,
    });

  const projectDb = (): string => join(paths.workspacePath, '.memory', 'cortex.db');
  const globalDb = (): string => join(paths.xdgDataHome, 'cortex', 'global.db');
  const claudeDir = (): string =>
    join(paths.homeDir, '.claude', 'projects', mangleCwd(paths.workspacePath));
  const piDir = (): string =>
    join(paths.homeDir, '.pi', 'agent', 'sessions', manglePiCwd(paths.workspacePath));
  const runDir = (): string => join(paths.homeDir, '.cache', 'reclaw', 'cortex-usefulness');
  const divergencePath = (): string =>
    join(paths.homeDir, '.cache', 'reclaw', 'cortex-usefulness-divergence.json');

  const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));

  it('scores used memories on all three backends and bumps both stores', async () => {
    const at = new Date('2026-12-31T06:00:00.000Z');
    const mtimeMs = at.getTime() - 60_000;
    createMemoryDb(projectDb(), [
      { id: 'p-1', summary: SUMMARY_CLAUDE },
      { id: 'p-archived', summary: SUMMARY_GLOBAL, status: 'archived' },
    ]);
    createMemoryDb(globalDb(), [{ id: 'g-1', summary: SUMMARY_GLOBAL }]);

    writeTranscript(
      join(claudeDir(), 'c-1.jsonl'),
      jsonl(claudeRecallAndAssistant(SUMMARY_CLAUDE)),
      mtimeMs,
    );
    writeTranscript(
      join(piDir(), '2026-12-31T05-00-00Z_p-1.jsonl'),
      jsonl(piRecallAndAssistant(SUMMARY_CLAUDE)),
      mtimeMs,
    );

    const workspaceUris = JSON.stringify([`file://${paths.workspacePath}`, 'file:///tmp/other']);
    createAgyIndex(paths.agyRoot, [
      {
        id: 'a-1',
        workspaceUris,
        agentName: 'reclaw',
        lastModified: '2026-12-31 05:00:00.000000000+00:00',
      },
      {
        id: 'a-scheduled',
        workspaceUris,
        agentName: 'reclaw-scheduled',
        lastModified: '2026-12-31 05:00:00.000000000+00:00',
      },
      {
        id: 'a-other-workspace',
        workspaceUris: '["file:///tmp/elsewhere"]',
        agentName: 'reclaw',
        lastModified: '2026-12-31 05:00:00.000000000+00:00',
      },
      {
        id: 'a-old',
        workspaceUris,
        agentName: 'reclaw',
        lastModified: '2026-12-29 05:00:00.000000000+00:00',
      },
      {
        id: 'a-other-agent',
        workspaceUris,
        agentName: 'probe',
        lastModified: '2026-12-31 05:00:00.000000000+00:00',
      },
      {
        id: 'a-missing-transcript',
        workspaceUris,
        agentName: 'reclaw',
        lastModified: '2026-12-31 05:00:00.000000000+00:00',
      },
    ]);
    writeAgyTranscript(paths.agyRoot, 'a-1', agyRecallAndAssistant(SUMMARY_GLOBAL));
    writeAgyTranscript(paths.agyRoot, 'a-scheduled', agyRecallAndAssistant(SUMMARY_GLOBAL));
    writeAgyTranscript(paths.agyRoot, 'a-other-workspace', agyRecallAndAssistant(SUMMARY_GLOBAL));
    writeAgyTranscript(paths.agyRoot, 'a-old', agyRecallAndAssistant(SUMMARY_GLOBAL));
    writeAgyTranscript(paths.agyRoot, 'a-other-agent', agyRecallAndAssistant(SUMMARY_GLOBAL));

    const outcome = await runAt(at);

    expect(outcome).toEqual({ kind: 'silent' });
    expect(readMemory(projectDb(), 'p-1')).toEqual({
      summary: SUMMARY_CLAUDE,
      status: 'active',
      access_count: 2,
      last_accessed_at: at.toISOString(),
      updated_at: at.toISOString(),
    });
    expect(readMemory(globalDb(), 'g-1')).toEqual({
      summary: SUMMARY_GLOBAL,
      status: 'active',
      access_count: 2,
      last_accessed_at: at.toISOString(),
      updated_at: at.toISOString(),
    });
    expect(readMemory(projectDb(), 'p-archived')).toEqual({
      summary: SUMMARY_GLOBAL,
      status: 'archived',
      access_count: 0,
      last_accessed_at: 'old',
      updated_at: 'old',
    });

    expect(readJson(join(runDir(), 'step1.json'))).toEqual({
      files: 4,
      recall_turns: 4,
      surfaced_total: 4,
      by_backend: {
        claude: { files: 1, recall_turns: 1, surfaced_total: 1 },
        pi: { files: 1, recall_turns: 1, surfaced_total: 1 },
        agy: { files: 2, recall_turns: 2, surfaced_total: 2 },
      },
      dead_backends: [],
      useful: [
        { summary: SUMMARY_CLAUDE, score: 1 },
        { summary: SUMMARY_GLOBAL, score: 1 },
      ],
    });
    expect(readJson(join(runDir(), 'matched.json'))).toEqual([
      { db: projectDb(), id: 'p-1' },
      { db: globalDb(), id: 'g-1' },
    ]);
    expect(readJson(divergencePath())).toEqual({
      streak: 0,
      last_divergence_date: null,
      last_match_date: '2026-12-31',
      recall_dead_streak: 0,
      last_recall_dead_date: null,
      last_recall_date: '2026-12-31',
      dead_backends: [],
    });
  });

  it('stays silent on a quiet day and overwrites stale observability files', async () => {
    createMemoryDb(projectDb(), []);
    createMemoryDb(globalDb(), []);
    mkdirSync(runDir(), { recursive: true });
    writeFileSync(join(runDir(), 'matched.json'), '[{"db":"stale","id":"stale"}]');

    const outcome = await runAt(new Date('2026-12-31T06:00:00.000Z'));

    expect(outcome).toEqual({ kind: 'silent' });
    expect(readJson(join(runDir(), 'matched.json'))).toEqual([]);
    expect(readJson(join(runDir(), 'step1.json'))).toEqual({
      files: 0,
      recall_turns: 0,
      surfaced_total: 0,
      by_backend: {
        claude: { files: 0, recall_turns: 0, surfaced_total: 0 },
        pi: { files: 0, recall_turns: 0, surfaced_total: 0 },
        agy: { files: 0, recall_turns: 0, surfaced_total: 0 },
      },
      dead_backends: [],
      useful: [],
    });
    expect(readJson(divergencePath())).toEqual({
      streak: 0,
      last_divergence_date: null,
      last_match_date: null,
      recall_dead_streak: 0,
      last_recall_dead_date: null,
      last_recall_date: '2026-12-31',
      dead_backends: [],
    });
  });

  it('alerts after three days of useful-summary matcher divergence', async () => {
    createMemoryDb(projectDb(), [{ id: 'unrelated', summary: 'Completely other words nine ten' }]);
    createMemoryDb(globalDb(), []);
    const days = ['2026-12-29', '2026-12-30', '2026-12-31'];
    const outcomes = [];

    for (const day of days) {
      const at = new Date(`${day}T06:00:00.000Z`);
      writeTranscript(
        join(claudeDir(), `c-${day}.jsonl`),
        jsonl(claudeRecallAndAssistant(SUMMARY_CLAUDE)),
        at.getTime() - 60_000,
      );
      outcomes.push(await runAt(at));
    }

    expect(outcomes[0]).toEqual({ kind: 'silent' });
    expect(outcomes[1]).toEqual({ kind: 'silent' });
    expect(outcomes[2]).toEqual({
      kind: 'message',
      text: '⚠️ Cortex-usefulness matcher divergence: useful>0 but matched=0 for 3 days running. Step 2 lookup is failing — schema/format may have drifted. Investigate before the signal becomes meaningless.',
    });
    expect(readJson(divergencePath())).toMatchObject({
      streak: 3,
      last_divergence_date: '2026-12-31',
      last_match_date: null,
      recall_dead_streak: 0,
      dead_backends: [],
    });
    expect(readJson(join(runDir(), 'matched.json'))).toEqual([]);
  });

  it('alerts after three days of recall death, then clears when transcripts disappear', async () => {
    createMemoryDb(projectDb(), []);
    createMemoryDb(globalDb(), []);
    const days = ['2026-12-29', '2026-12-30', '2026-12-31'];
    const outcomes = [];

    for (const day of days) {
      const at = new Date(`${day}T06:00:00.000Z`);
      const mtimeMs = at.getTime() - 3_600_000;
      for (const suffix of ['a', 'b', 'c']) {
        writeTranscript(
          join(piDir(), `2026-12-28_${day}-${suffix}.jsonl`),
          jsonl([
            {
              type: 'message',
              message: { role: 'user', content: [{ type: 'text', text: 'hi' }] },
            },
          ]),
          mtimeMs,
        );
      }
      outcomes.push(await runAt(at));
    }

    expect(outcomes[0]).toEqual({ kind: 'silent' });
    expect(outcomes[1]).toEqual({ kind: 'silent' });
    expect(outcomes[2]).toEqual({
      kind: 'message',
      text: "⚠️ Cortex-usefulness recall death on backend(s) pi: transcripts scanned but 0 CORTEX_RECALL blocks found for 3 days running. The recall hook or that backend's transcript format likely changed — usefulness signal from those runs is being dropped silently. Investigate.",
    });
    expect(readJson(divergencePath())).toMatchObject({
      recall_dead_streak: 3,
      last_recall_dead_date: '2026-12-31',
      dead_backends: ['pi'],
    });

    const reset = await runAt(new Date('2027-01-01T06:00:00.000Z'));
    expect(reset).toEqual({ kind: 'silent' });
    expect(readJson(divergencePath())).toMatchObject({
      recall_dead_streak: 0,
      dead_backends: [],
      last_recall_date: '2027-01-01',
      last_recall_dead_date: '2026-12-31',
    });
  });

  it('skips an absent optional store while still matching the present one, and throws on a corrupt store', async () => {
    const at = new Date('2026-12-31T06:00:00.000Z');
    createMemoryDb(globalDb(), [{ id: 'g-1', summary: SUMMARY_CLAUDE }]);
    writeTranscript(
      join(claudeDir(), 'c-1.jsonl'),
      jsonl(claudeRecallAndAssistant(SUMMARY_CLAUDE)),
      at.getTime() - 60_000,
    );
    expect(await runAt(at)).toEqual({ kind: 'silent' });
    expect(readMemory(globalDb(), 'g-1').access_count).toBe(2);
    expect(readJson(join(runDir(), 'matched.json'))).toEqual([{ db: globalDb(), id: 'g-1' }]);

    // A corrupt database file must fail loudly instead of silently hiding behind the other store.
    mkdirSync(dirname(projectDb()), { recursive: true });
    writeFileSync(projectDb(), 'not a sqlite database');
    await expect(runAt(at)).rejects.toThrow();
  });

  it.skipIf(process.getuid?.() === 0)(
    'throws on parent-directory EACCES instead of treating the store as absent',
    async () => {
      const at = new Date('2026-12-31T06:00:00.000Z');
      createMemoryDb(projectDb(), [{ id: 'p-1', summary: SUMMARY_CLAUDE }]);
      createMemoryDb(globalDb(), [{ id: 'g-1', summary: SUMMARY_CLAUDE }]);
      const memDir = dirname(projectDb());
      chmodSync(memDir, 0o000);
      try {
        await expect(runAt(at)).rejects.toMatchObject({ code: 'EACCES' });
      } finally {
        chmodSync(memDir, 0o700);
      }
    },
  );

  it('recovers from a corrupt divergence state file and logs an error', async () => {
    const at = new Date('2026-12-31T06:00:00.000Z');
    createMemoryDb(projectDb(), []);
    createMemoryDb(globalDb(), []);
    mkdirSync(dirname(divergencePath()), { recursive: true });
    writeFileSync(divergencePath(), '{corrupt json');
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await runAt(at)).toEqual({ kind: 'silent' });
      expect(logged).toHaveBeenCalledWith(
        'divergence state not in the expected format, starting fresh:',
        divergencePath(),
      );
    } finally {
      logged.mockRestore();
    }
    expect(readJson(divergencePath())).toEqual({
      streak: 0,
      last_divergence_date: null,
      last_match_date: null,
      recall_dead_streak: 0,
      last_recall_dead_date: null,
      last_recall_date: '2026-12-31',
      dead_backends: [],
    });
  });

  it('scans nested Pi session subdirectories recursively', async () => {
    const at = new Date('2026-12-31T06:00:00.000Z');
    createMemoryDb(projectDb(), [{ id: 'p-nested', summary: SUMMARY_CLAUDE }]);
    createMemoryDb(globalDb(), []);
    writeTranscript(
      join(piDir(), 'nested', '2026-12-31T05-00-00Z_p-nested.jsonl'),
      jsonl(piRecallAndAssistant(SUMMARY_CLAUDE)),
      at.getTime() - 60_000,
    );

    expect(await runAt(at)).toEqual({ kind: 'silent' });
    expect(readMemory(projectDb(), 'p-nested').access_count).toBe(2);
  });

  it('fails loudly when agy conversation_summaries.db is corrupt', async () => {
    const at = new Date('2026-12-31T06:00:00.000Z');
    createMemoryDb(projectDb(), []);
    createMemoryDb(globalDb(), []);
    mkdirSync(paths.agyRoot, { recursive: true });
    writeFileSync(join(paths.agyRoot, 'conversation_summaries.db'), 'not a sqlite db');

    await expect(runAt(at)).rejects.toThrow();
  });

  it('matches a store summary against an HTML-escaped recall surface', async () => {
    const at = new Date('2026-12-31T06:00:00.000Z');
    createMemoryDb(projectDb(), [{ id: 'p-esc', summary: 'alpha < beta & gamma' }]);
    createMemoryDb(globalDb(), []);
    writeTranscript(
      join(claudeDir(), 'c-esc.jsonl'),
      jsonl(claudeRecallAndAssistant('alpha &lt; beta &amp; gamma')),
      at.getTime() - 60_000,
    );

    expect(await runAt(at)).toEqual({ kind: 'silent' });
    expect(readMemory(projectDb(), 'p-esc').access_count).toBe(2);
  });
});
