import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  listAgyConversations,
  matchesWorkspaceUri,
  parseSummaryTimestampMs,
  parseWorkspaceUris,
} from './agy-conversations.js';

describe('parseWorkspaceUris', () => {
  it('returns the string entries of the JSON array', () => {
    expect(parseWorkspaceUris('["file:///a","file:///b"]')).toEqual(['file:///a', 'file:///b']);
  });

  it('skips entries that are not strings', () => {
    expect(parseWorkspaceUris('["file:///a", 1, null, {"x":1}, "file:///b"]')).toEqual([
      'file:///a',
      'file:///b',
    ]);
  });

  it('returns an empty list for malformed or non-array JSON', () => {
    for (const raw of ['', 'not-json', '{}', '"x"', '42', 'null']) {
      expect(parseWorkspaceUris(raw)).toEqual([]);
    }
  });
});

describe('matchesWorkspaceUri', () => {
  const workspace = '/home/peterstorm/dev/claude-plugins/reclaw/workspace';

  it('matches the file URI agy stores for the workspace', () => {
    expect(matchesWorkspaceUri([`file://${workspace}`, 'file:///tmp/other'], workspace)).toBe(true);
  });

  it('ignores trailing slashes on either side', () => {
    expect(matchesWorkspaceUri([`file://${workspace}/`], `${workspace}/`)).toBe(true);
    expect(matchesWorkspaceUri([`file://${workspace}`], `${workspace}//`)).toBe(true);
  });

  it('matches a percent-encoded pathToFileURL href', () => {
    const spaced = '/tmp/a b/ws';
    expect(matchesWorkspaceUri([pathToFileURL(spaced).href], spaced)).toBe(true);
  });

  it('does not match another workspace or an empty list', () => {
    expect(matchesWorkspaceUri([`file://${workspace}-other`], workspace)).toBe(false);
    expect(matchesWorkspaceUri([], workspace)).toBe(false);
    expect(matchesWorkspaceUri(['file:///tmp/other'], workspace)).toBe(false);
  });
});

describe('parseSummaryTimestampMs', () => {
  it("parses Go's nanosecond datetime strings", () => {
    expect(parseSummaryTimestampMs('2026-12-31 19:01:19.113733489+00:00')).toBe(
      Date.parse('2026-12-31T19:01:19.113+00:00'),
    );
  });

  it('parses ISO strings and short sub-second fractions', () => {
    expect(parseSummaryTimestampMs('2026-12-31T19:01:19.113Z')).toBe(1798743679113);
    expect(parseSummaryTimestampMs('2026-12-31 19:01:19.5+00:00')).toBe(1798743679500);
  });

  it('returns null for an unparseable value', () => {
    for (const raw of ['', 'nope', '2026-13-45 99:99:99+00:00']) {
      expect(parseSummaryTimestampMs(raw)).toBeNull();
    }
  });
});

describe('listAgyConversations', () => {
  let root: string;
  let agyRoot: string;
  let dbPath: string;

  const workspace = '/home/user/reclaw/workspace';
  const sinceMs = Date.parse('2026-12-31T00:00:00.000Z');
  const recent = '2026-12-31 12:00:00.000000000+00:00';
  const recentMs = Date.parse('2026-12-31T12:00:00.000Z');
  const old = '2026-12-29 12:00:00.000000000+00:00';

  type Row = Readonly<{
    id: string;
    uris: string;
    agent: string;
    modified: string;
  }>;

  const createIndex = (): DatabaseSync => {
    mkdirSync(agyRoot, { recursive: true });
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      workspace_uris TEXT NOT NULL,
      agent_name TEXT NOT NULL,
      last_modified_time TEXT NOT NULL
    )`);
    return db;
  };

  const insert = (db: DatabaseSync, row: Row): void => {
    db.prepare(
      `INSERT INTO conversation_summaries
        (conversation_id, workspace_uris, agent_name, last_modified_time)
       VALUES (?, ?, ?, ?)`,
    ).run(row.id, row.uris, row.agent, row.modified);
  };

  const addTranscript = (id: string): string => {
    const path = join(agyRoot, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '');
    return path;
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'agy-conversations-'));
    agyRoot = join(root, 'agy');
    dbPath = join(agyRoot, 'conversation_summaries.db');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('returns nothing when the summaries database does not exist', () => {
    expect(listAgyConversations({ workspacePath: workspace, sinceMs, agyRoot })).toEqual([]);
  });

  it('returns the matching conversations with their transcript path', () => {
    const db = createIndex();
    const transcriptPath = addTranscript('match-1');
    insert(db, {
      id: 'match-1',
      uris: JSON.stringify([`file://${workspace}`, 'file:///tmp/scratch']),
      agent: 'reclaw',
      modified: recent,
    });
    db.close();

    expect(listAgyConversations({ workspacePath: workspace, sinceMs, agyRoot })).toEqual([
      { conversationId: 'match-1', agentName: 'reclaw', lastModifiedMs: recentMs, transcriptPath },
    ]);
  });

  it('filters on workspace, age, agent name, bad rows and missing transcripts', () => {
    const db = createIndex();
    const matchingUris = JSON.stringify([`file://${workspace}`]);
    const rows: readonly Row[] = [
      {
        id: 'wrong-workspace',
        uris: '["file:///tmp/elsewhere"]',
        agent: 'reclaw',
        modified: recent,
      },
      { id: 'old', uris: matchingUris, agent: 'reclaw', modified: old },
      { id: 'missing-transcript', uris: matchingUris, agent: 'reclaw', modified: recent },
      { id: 'bad-uris', uris: 'not json', agent: 'reclaw', modified: recent },
      { id: 'bad-time', uris: matchingUris, agent: 'reclaw', modified: 'not a time' },
      { id: 'good-reclaw', uris: matchingUris, agent: 'reclaw', modified: recent },
      { id: 'good-scheduled', uris: matchingUris, agent: 'reclaw-scheduled', modified: recent },
      { id: 'other-agent', uris: matchingUris, agent: 'probe', modified: recent },
      { id: 'trailing-slash', uris: `["file://${workspace}/"]`, agent: 'reclaw', modified: recent },
    ];
    for (const row of rows) insert(db, row);
    db.close();
    for (const id of [
      'wrong-workspace',
      'old',
      'bad-uris',
      'bad-time',
      'good-reclaw',
      'good-scheduled',
      'other-agent',
      'trailing-slash',
    ]) {
      addTranscript(id);
    }

    const all = listAgyConversations({ workspacePath: workspace, sinceMs, agyRoot });
    expect(all.map((r) => r.conversationId).sort()).toEqual(
      ['good-reclaw', 'good-scheduled', 'other-agent', 'trailing-slash'].sort(),
    );

    const reclawOnly = listAgyConversations({
      workspacePath: workspace,
      sinceMs,
      agyRoot,
      agentNames: ['reclaw', 'reclaw-scheduled'],
    });
    expect(reclawOnly.map((r) => r.conversationId).sort()).toEqual(
      ['good-reclaw', 'good-scheduled', 'trailing-slash'].sort(),
    );

    expect(
      listAgyConversations({ workspacePath: workspace, sinceMs, agyRoot, agentNames: [] }),
    ).toEqual([]);
  });

  it('matches a workspace path with spaces against an encoded file URI', () => {
    const spacedWorkspace = '/tmp/a b/ws';
    const db = createIndex();
    addTranscript('encoded');
    insert(db, {
      id: 'encoded',
      uris: JSON.stringify([pathToFileURL(spacedWorkspace).href]),
      agent: 'reclaw',
      modified: recent,
    });
    db.close();

    expect(
      listAgyConversations({ workspacePath: spacedWorkspace, sinceMs, agyRoot }).map(
        (r) => r.conversationId,
      ),
    ).toEqual(['encoded']);
  });

  it('rejects path-traversal conversation ids and warns when malformed rows are skipped', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const db = createIndex();
    const matchingUris = JSON.stringify([`file://${workspace}`]);
    insert(db, { id: '../escape', uris: matchingUris, agent: 'reclaw', modified: recent });
    insert(db, { id: 'bad-uris', uris: 'not json', agent: 'reclaw', modified: recent });
    insert(db, { id: 'bad-time', uris: matchingUris, agent: 'reclaw', modified: 'not a time' });
    insert(db, { id: 'valid', uris: matchingUris, agent: 'reclaw', modified: recent });
    db.close();
    addTranscript('valid');

    try {
      const results = listAgyConversations({ workspacePath: workspace, sinceMs, agyRoot });
      expect(results.map((r) => r.conversationId)).toEqual(['valid']);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('schema=1, workspace_uris=1, timestamp=1'),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it.skipIf(process.getuid?.() === 0)(
    'rethrows non-ENOENT errors when checking transcript presence under brain/',
    () => {
      const db = createIndex();
      const matchingUris = JSON.stringify([`file://${workspace}`]);
      insert(db, { id: 'locked', uris: matchingUris, agent: 'reclaw', modified: recent });
      db.close();
      const brainDir = join(agyRoot, 'brain');
      mkdirSync(brainDir, { recursive: true });
      chmodSync(brainDir, 0o000);
      try {
        expect(() =>
          listAgyConversations({ workspacePath: workspace, sinceMs, agyRoot }),
        ).toThrow();
      } finally {
        chmodSync(brainDir, 0o700);
      }
    },
  );
});
