import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mangleCwd, manglePiCwd } from './cortex-extract.js';
import {
  type GhRunner,
  type HostInputContext,
  type MergeDeskListOutcome,
  createHostInputResolver,
  formatMergeDeskOutcome,
  runMergeDeskList,
} from './host-inputs.js';

const PERSONA = 'You are a personal AI assistant. Be concise.';
const SCHEDULED_PROMPT = 'Reclaw scheduled skill run: morning-briefing';
const NOW = new Date('2026-12-31T06:00:00.000Z');
const RECENT_MS = NOW.getTime() - 60_000;
const OLD_MS = NOW.getTime() - 8 * 24 * 60 * 60 * 1000;

const jsonl = (records: readonly unknown[]): string =>
  records.map((record) => JSON.stringify(record)).join('\n');

const claudeConversation = (systemPrompt: string | readonly string[]): readonly unknown[] => [
  { type: 'attachment', attachment: { type: 'prompt_snapshot', systemPrompt } },
  { type: 'user', timestamp: '2026-12-30T10:00:00Z', message: { content: 'please fix it' } },
  {
    type: 'assistant',
    timestamp: '2026-12-30T10:00:01Z',
    message: {
      content: [
        { type: 'text', text: 'I fixed it.' },
        { type: 'tool_use', name: 'Bash' },
        { type: 'tool_use', name: 'Bash' },
        { type: 'tool_use', name: 'Read' },
        { type: 'tool_use', name: 'Edit' },
      ],
    },
  },
  { type: 'user', timestamp: '2026-12-30T10:00:02Z', message: { content: 'nope, wrong' } },
];

const piConversation = (addendum: string, correction?: string): readonly unknown[] => [
  { type: 'message', message: { role: 'system', sections: { addendum } } },
  {
    type: 'message',
    timestamp: '2026-12-30T11:00:00Z',
    message: { role: 'user', content: [{ type: 'text', text: 'hello' }] },
  },
  {
    type: 'message',
    timestamp: '2026-12-30T11:00:01Z',
    message: {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Hi there.' },
        { type: 'toolCall', name: 'bash' },
        { type: 'toolCall', name: 'read' },
        { type: 'toolCall', name: 'edit' },
      ],
    },
  },
  ...(correction === undefined
    ? []
    : [
        {
          type: 'message',
          timestamp: '2026-12-30T11:00:02Z',
          message: { role: 'user', content: [{ type: 'text', text: correction }] },
        },
      ]),
];

const agyConversation = (): readonly unknown[] => [
  {
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    created_at: '2026-12-30T12:00:00Z',
    content: '<USER_REQUEST>check this</USER_REQUEST>',
  },
  {
    type: 'PLANNER_RESPONSE',
    created_at: '2026-12-30T12:00:01Z',
    content: 'Checked.',
    tool_calls: [{ name: 'run_command' }, { name: 'read_file' }, { name: 'write_file' }],
  },
  {
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    created_at: '2026-12-30T12:00:02Z',
    content: '<USER_REQUEST>nope, wrong</USER_REQUEST>',
  },
];

const writeTimedTranscript = (path: string, content: string, mtimeMs: number): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  const mtime = new Date(mtimeMs);
  utimesSync(path, mtime, mtime);
};

type AgySummary = Readonly<{
  id: string;
  uris: string;
  agent: string;
  modified: string;
}>;

const writeAgyIndex = (agyRoot: string, summaries: readonly AgySummary[]): void => {
  mkdirSync(agyRoot, { recursive: true });
  const db = new DatabaseSync(join(agyRoot, 'conversation_summaries.db'));
  try {
    db.exec(
      'CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT NOT NULL, agent_name TEXT NOT NULL, last_modified_time TEXT NOT NULL)',
    );
    const statement = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)');
    for (const summary of summaries) {
      statement.run(summary.id, summary.uris, summary.agent, summary.modified);
    }
  } finally {
    db.close();
  }
};

const agyTranscriptPath = (agyRoot: string, id: string): string =>
  join(agyRoot, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl');

const writeAgyTranscript = (agyRoot: string, id: string, records: readonly unknown[]): string => {
  const path = agyTranscriptPath(agyRoot, id);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, jsonl(records));
  return path;
};

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));

describe('formatMergeDeskOutcome', () => {
  it('returns the trimmed stdout when merge-desk listed open pull requests', () => {
    expect(formatMergeDeskOutcome({ ok: true, stdout: ' loom#463 (7d)\nloom#464 (1d)\n' })).toBe(
      'loom#463 (7d)\nloom#464 (1d)',
    );
  });

  it('says none when merge-desk printed nothing', () => {
    expect(formatMergeDeskOutcome({ ok: true, stdout: ' \n\t' })).toBe(
      '(none — no open pull requests)',
    );
  });

  it('reports a failure with the trimmed detail', () => {
    expect(formatMergeDeskOutcome({ ok: false, detail: '  permission denied  ' })).toBe(
      '(merge-desk list failed: permission denied)',
    );
  });

  it('caps a long failure detail at 400 characters', () => {
    const detail = `  ${'x'.repeat(500)}  `;
    expect(formatMergeDeskOutcome({ ok: false, detail })).toBe(
      `(merge-desk list failed: ${'x'.repeat(400)})`,
    );
  });

  it('keeps every failure sentence within the cap, whatever the detail', () => {
    fc.assert(
      fc.property(fc.string(), (detail) => {
        const formatted = formatMergeDeskOutcome({ ok: false, detail });
        const prefix = '(merge-desk list failed: ';
        expect(formatted.startsWith(prefix)).toBe(true);
        expect(formatted.endsWith(')')).toBe(true);
        expect(formatted.length).toBeLessThanOrEqual(prefix.length + 400 + 1);
      }),
    );
  });
});

describe('createHostInputResolver', () => {
  type Paths = Readonly<{
    root: string;
    workspacePath: string;
    homeDir: string;
    agyRoot: string;
    evolveCacheDir: string;
  }>;

  let paths: Paths;

  beforeEach(() => {
    const root = mkdtempSync(join(tmpdir(), 'host-inputs-'));
    const homeDir = join(root, 'home');
    const workspacePath = join(root, 'workspace');
    paths = {
      root,
      workspacePath,
      homeDir,
      agyRoot: join(homeDir, '.gemini', 'antigravity-cli'),
      evolveCacheDir: join(homeDir, '.cache', 'reclaw', 'reclaw-evolve'),
    };
    mkdirSync(workspacePath, { recursive: true });
    mkdirSync(homeDir, { recursive: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(paths.root, { recursive: true, force: true });
  });

  const resolver = (overrides: Parameters<typeof createHostInputResolver>[0] = {}) =>
    createHostInputResolver({
      homeDir: paths.homeDir,
      agyRoot: paths.agyRoot,
      evolveCacheDir: paths.evolveCacheDir,
      ...overrides,
    });

  const context = (overrides: Partial<HostInputContext> = {}): HostInputContext => ({
    workspacePath: paths.workspacePath,
    now: NOW,
    skillId: 'morning-briefing' as HostInputContext['skillId'],
    timezone: 'Europe/Copenhagen',
    ...overrides,
  });

  const claudeDir = (): string =>
    join(paths.homeDir, '.claude', 'projects', mangleCwd(paths.workspacePath));
  const piDir = (): string =>
    join(paths.homeDir, '.pi', 'agent', 'sessions', manglePiCwd(paths.workspacePath));

  it('runs merge-desk list and formats its output', async () => {
    const runMergeDeskList = vi
      .fn<() => Promise<MergeDeskListOutcome>>()
      .mockResolvedValue({ ok: true, stdout: 'loom#463 (7d, not marked as ready)\n' });

    const result = await resolver({ runMergeDeskList })(['merge-desk-list'], context());

    expect(result).toEqual({ mergeDeskList: 'loom#463 (7d, not marked as ready)' });
    expect(runMergeDeskList).toHaveBeenCalledOnce();
    expect(existsSync(join(paths.evolveCacheDir, 'digest.json'))).toBe(false);
  });

  it('formats a merge-desk failure and an empty list without throwing', async () => {
    const runMergeDeskList = vi
      .fn<() => Promise<MergeDeskListOutcome>>()
      .mockResolvedValueOnce({ ok: false, detail: ' rate limited ' })
      .mockResolvedValueOnce({ ok: true, stdout: '' });
    const resolve = resolver({ runMergeDeskList });
    const ctx = context();

    await expect(resolve(['merge-desk-list'], ctx)).resolves.toEqual({
      mergeDeskList: '(merge-desk list failed: rate limited)',
    });
    await expect(resolve(['merge-desk-list'], ctx)).resolves.toEqual({
      mergeDeskList: '(none — no open pull requests)',
    });
  });

  it('runs each requested input once when the list repeats one', async () => {
    const runMergeDeskList = vi
      .fn<() => Promise<MergeDeskListOutcome>>()
      .mockResolvedValue({ ok: true, stdout: 'loom#1 (1d)' });

    const result = await resolver({ runMergeDeskList })(
      ['merge-desk-list', 'merge-desk-list'],
      context(),
    );

    expect(result).toEqual({ mergeDeskList: 'loom#1 (1d)' });
    expect(runMergeDeskList).toHaveBeenCalledOnce();
  });

  it('returns nothing for an empty input list', async () => {
    const runMergeDeskList = vi.fn<() => Promise<MergeDeskListOutcome>>();
    const result = await resolver({ runMergeDeskList })([], context());
    expect(result).toEqual({});
    expect(runMergeDeskList).not.toHaveBeenCalled();
  });

  it('runs merge-desk with list and returns stdout on success', async () => {
    const stubBin = join(paths.root, 'list-bin');
    mkdirSync(stubBin, { recursive: true });
    const stub = join(stubBin, 'merge-desk');
    writeFileSync(stub, '#!/bin/sh\n[ "$1" = "list" ] || exit 9\necho "reclaw#65 (0d) waits"\n', {
      mode: 0o755,
    });
    vi.stubEnv('PATH', `${stubBin}:/bin:/usr/bin`);

    await expect(runMergeDeskList()).resolves.toEqual({
      ok: true,
      stdout: 'reclaw#65 (0d) waits\n',
    });
  });

  it('turns a missing merge-desk binary into a failure sentence instead of throwing', async () => {
    const emptyBin = join(paths.root, 'empty-bin');
    mkdirSync(emptyBin, { recursive: true });
    vi.stubEnv('PATH', emptyBin);
    try {
      const result = await resolver()(['merge-desk-list'], context());
      expect(result.mergeDeskList).toMatch(/^\(merge-desk list failed: .+\)$/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('digests conversational sessions from Claude, Pi and agy, skipping scheduled and old runs', async () => {
    const runMergeDeskList = vi.fn<() => Promise<MergeDeskListOutcome>>();

    // Claude: one recent conversation, one old, one scheduled.
    writeTimedTranscript(
      join(claudeDir(), 'c-recent.jsonl'),
      jsonl(claudeConversation([PERSONA])),
      RECENT_MS,
    );
    writeTimedTranscript(
      join(claudeDir(), 'c-old.jsonl'),
      jsonl(claudeConversation([PERSONA])),
      OLD_MS,
    );
    writeTimedTranscript(
      join(claudeDir(), 'c-scheduled.jsonl'),
      jsonl(claudeConversation(`${PERSONA}\n\n${SCHEDULED_PROMPT}`)),
      RECENT_MS,
    );
    writeTimedTranscript(join(claudeDir(), 'not-a-transcript.txt'), 'ignored', RECENT_MS);

    // Pi: one recent conversation with a correction, one nested conversation, scheduled and old ones.
    writeTimedTranscript(
      join(piDir(), '2026-12-31T11-00-00Z_p-recent.jsonl'),
      jsonl(piConversation(PERSONA, 'instead use the other file')),
      RECENT_MS,
    );
    writeTimedTranscript(
      join(piDir(), 'nested', '2026-12-30T10-00-00Z_p-nested.jsonl'),
      jsonl(piConversation(PERSONA)),
      RECENT_MS,
    );
    writeTimedTranscript(
      join(piDir(), '2026-12-31T12-00-00Z_p-scheduled.jsonl'),
      jsonl(piConversation(`${PERSONA}\n\n${SCHEDULED_PROMPT}`)),
      RECENT_MS,
    );
    writeTimedTranscript(
      join(piDir(), '2026-12-20T10-00-00Z_p-old.jsonl'),
      jsonl(piConversation(PERSONA)),
      OLD_MS,
    );

    // agy: only the reclaw chat in this workspace within 7 days contributes.
    const workspaceUris = JSON.stringify([`file://${paths.workspacePath}`, 'file:///tmp/other']);
    const recent = '2026-12-31 05:00:00.000000000+00:00';
    writeAgyIndex(paths.agyRoot, [
      { id: 'a-recent', uris: workspaceUris, agent: 'reclaw', modified: recent },
      { id: 'a-scheduled', uris: workspaceUris, agent: 'reclaw-scheduled', modified: recent },
      {
        id: 'a-other-workspace',
        uris: '["file:///tmp/elsewhere"]',
        agent: 'reclaw',
        modified: recent,
      },
      {
        id: 'a-old',
        uris: workspaceUris,
        agent: 'reclaw',
        modified: '2026-12-23 05:00:00.000000000+00:00',
      },
      { id: 'a-other-agent', uris: workspaceUris, agent: 'probe', modified: recent },
      { id: 'a-missing-transcript', uris: workspaceUris, agent: 'reclaw', modified: recent },
    ]);
    const aRecentPath = writeAgyTranscript(paths.agyRoot, 'a-recent', agyConversation());
    for (const id of ['a-scheduled', 'a-other-workspace', 'a-old', 'a-other-agent']) {
      writeAgyTranscript(paths.agyRoot, id, agyConversation());
    }

    const result = await resolver({ runMergeDeskList })(['evolve-digest'], context());

    const digestPath = join(paths.evolveCacheDir, 'digest.json');
    expect(result).toEqual({ evolveDigestPath: digestPath });
    expect(runMergeDeskList).not.toHaveBeenCalled();
    expect(statSync(digestPath).mode & 0o777).toBe(0o600);
    expect(readdirSync(paths.evolveCacheDir)).toEqual(['digest.json']);
    expect(readJson(digestPath)).toEqual({
      generatedAt: NOW.toISOString(),
      windowDays: 7,
      byBackend: { claude: 1, pi: 2, agy: 1 },
      sessionCount: 4,
      userTurnCount: 7,
      sampledUserTurnCount: 7,
      corrections: [
        {
          ts: '2026-12-30T10:00:02Z',
          sid: 'c-recent',
          file: join(claudeDir(), 'c-recent.jsonl'),
          backend: 'claude',
          userText: 'nope, wrong',
          priorAssistantText: 'I fixed it.',
        },
        {
          ts: '2026-12-30T11:00:02Z',
          sid: 'p-recent',
          file: join(piDir(), '2026-12-31T11-00-00Z_p-recent.jsonl'),
          backend: 'pi',
          userText: 'instead use the other file',
          priorAssistantText: 'Hi there.',
        },
        {
          ts: '2026-12-30T12:00:02Z',
          sid: 'a-recent',
          file: aRecentPath,
          backend: 'agy',
          userText: 'nope, wrong',
          priorAssistantText: 'Checked.',
        },
      ],
      trigrams: [
        { sequence: 'bash read edit', count: 3, sessionCount: 3 },
        { sequence: 'run_command read_file write_file', count: 1, sessionCount: 1 },
      ],
      scanWarnings: [],
    });
  });

  it('writes an empty digest when every transcript source is missing', async () => {
    const result = await resolver()(['evolve-digest'], context());

    const digestPath = join(paths.evolveCacheDir, 'digest.json');
    expect(result).toEqual({ evolveDigestPath: digestPath });
    expect(readJson(digestPath)).toEqual({
      generatedAt: NOW.toISOString(),
      windowDays: 7,
      byBackend: { claude: 0, pi: 0, agy: 0 },
      sessionCount: 0,
      userTurnCount: 0,
      sampledUserTurnCount: 0,
      corrections: [],
      trigrams: [],
      scanWarnings: [],
    });
  });

  it('collects git activity through the injected gh runner with the skill context', async () => {
    const calls: string[][] = [];
    const runGh: GhRunner = async (args) => {
      calls.push([...args]);
      if (args.includes('user/repos?sort=pushed&per_page=30&type=owner')) {
        return {
          ok: true,
          stdout: jsonl([{ full_name: 'peterstorm/loom', pushed_at: '2026-12-31T05:30:00Z' }]),
        };
      }
      if (args.some((arg) => arg.startsWith('repos/') && arg.includes('/branches'))) {
        return { ok: true, stdout: jsonl([{ name: 'main' }]) };
      }
      if (args.some((arg) => arg.startsWith('repos/') && arg.endsWith('/commits'))) {
        return { ok: true, stdout: jsonl([{ sha: 'aaaaaaa', title: 'Fix the thing' }]) };
      }
      if (args.some((arg) => arg.startsWith('repos/') && arg.includes('/pulls?'))) {
        return { ok: true, stdout: '' };
      }
      throw new Error(`unexpected gh args: ${args.join(' ')}`);
    };

    const result = await resolver({ gitActivity: { runGh } })(['git-activity'], {
      ...context(),
      skillId: 'evening-journal' as HostInputContext['skillId'],
    });

    expect(result.gitActivity).toContain('peterstorm/loom');
    expect(result.gitActivity).toContain('main aaaaaaa Fix the thing');
    expect(calls[0]).toEqual([
      'api',
      'user/repos?sort=pushed&per_page=30&type=owner',
      '--jq',
      '.[] | {full_name, pushed_at}',
    ]);
    const commitCall = calls.find((args) => args.some((arg) => arg.endsWith('/commits')));
    expect(commitCall).toContain('since=2026-12-30T23:00:00Z');
    expect(commitCall).toContain('per_page=20');
  });

  it('formats distinct stdout and stderr from a nonzero merge-desk exit without duplicating stderr', async () => {
    const stubBin = join(paths.root, 'stub-bin');
    mkdirSync(stubBin, { recursive: true });
    const stub = join(stubBin, 'merge-desk');
    writeFileSync(stub, '#!/bin/sh\necho "stdout context"\necho "stderr reason" >&2\nexit 2\n', {
      mode: 0o755,
    });
    vi.stubEnv('PATH', `${stubBin}:/bin:/usr/bin`);
    const result = await resolver()(['merge-desk-list'], context());
    expect(result.mergeDeskList).toBe('(merge-desk list failed: stderr reason — stdout context)');
  });

  it('records scanWarnings and still digests Claude/Pi when agy conversation_summaries.db is corrupt', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    writeTimedTranscript(
      join(claudeDir(), 'c-good.jsonl'),
      jsonl(claudeConversation([PERSONA])),
      RECENT_MS,
    );
    writeTimedTranscript(
      join(piDir(), '2026-12-31T11-00-00Z_p-good.jsonl'),
      jsonl(piConversation(PERSONA)),
      RECENT_MS,
    );
    mkdirSync(paths.agyRoot, { recursive: true });
    writeFileSync(join(paths.agyRoot, 'conversation_summaries.db'), 'corrupt sqlite bytes');

    const result = await resolver()(['evolve-digest'], context());
    if (result.evolveDigestPath === undefined) throw new Error('expected digest path');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('agy conversation index'));
    expect(readJson(result.evolveDigestPath)).toMatchObject({
      byBackend: { claude: 1, pi: 1, agy: 0 },
      sessionCount: 2,
      scanWarnings: [expect.stringContaining('agy conversation index')],
    });
  });

  it('forwards malformed agy summary row warnings into digest.scanWarnings', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    writeAgyIndex(paths.agyRoot, [
      {
        id: 'bad-time',
        uris: JSON.stringify([`file://${paths.workspacePath}`]),
        agent: 'reclaw',
        modified: 'not a timestamp',
      },
    ]);

    const result = await resolver()(['evolve-digest'], context());
    if (result.evolveDigestPath === undefined) throw new Error('expected digest path');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('malformed summary rows'));
    expect(readJson(result.evolveDigestPath)).toMatchObject({
      sessionCount: 0,
      scanWarnings: [expect.stringContaining('malformed summary rows')],
    });
  });

  it.skipIf(process.getuid?.() === 0)(
    'warns about an unreadable transcript and digests the readable ones',
    async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      writeTimedTranscript(
        join(claudeDir(), 'good.jsonl'),
        jsonl(claudeConversation([PERSONA])),
        RECENT_MS,
      );
      const unreadable = join(claudeDir(), 'bad.jsonl');
      writeTimedTranscript(unreadable, jsonl(claudeConversation([PERSONA])), RECENT_MS);
      chmodSync(unreadable, 0o000);

      try {
        const result = await resolver()(['evolve-digest'], context());
        if (result.evolveDigestPath === undefined) throw new Error('expected a digest path');
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('bad.jsonl'));
        expect(readJson(result.evolveDigestPath)).toMatchObject({
          sessionCount: 1,
          byBackend: { claude: 1, pi: 0, agy: 0 },
        });
      } finally {
        chmodSync(unreadable, 0o600);
      }
    },
  );
});
