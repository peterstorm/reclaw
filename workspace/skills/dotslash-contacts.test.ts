import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScriptContext } from '../../src/core/script-skill.js';
import type { SkillId } from '../../src/core/types.js';
import { PROGRESS_FILE, run } from './dotslash-contacts.js';

const line = (timestamp: string, message: string): string =>
  `${JSON.stringify({ email: 'ann@example.com', message, timestamp, ip: '203.0.113.7' })}\n`;

const contextWith = (files: Map<string, string>, now: string): ScriptContext => ({
  skillId: 'dotslash-contacts' as SkillId,
  stateDir: {
    readFile: async (name) => files.get(name),
    writeFileAtomic: async (name, contents) => {
      files.set(name, contents);
    },
    remove: async (name) => {
      files.delete(name);
    },
  },
  env: {},
  now: () => new Date(now),
});

describe('dotslash.dev contacts (script)', () => {
  let folder: string;
  let files: Map<string, string>;

  /** A kubectl that says what it was asked and prints `contacts`, or fails. */
  const kubectlGives = (contacts: string, exitCode = 0): void => {
    writeFileSync(join(folder, 'contacts'), contacts);
    const script = `#!/bin/sh\necho "$*" > "${folder}/asked"\ncat "${folder}/contacts"\nexit ${exitCode}\n`;
    writeFileSync(join(folder, 'kubectl'), script);
    chmodSync(join(folder, 'kubectl'), 0o755);
  };

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'kubectl-'));
    files = new Map();
    vi.stubEnv('PATH', `${folder}${delimiter}${process.env.PATH}`);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(folder, { recursive: true, force: true });
  });

  const wrote =
    line('2026-12-20T10:00:00Z', 'NINE DAYS AGO') + line('2026-12-28T10:00:00Z', 'FIRST');

  it('reports the last week on its first run, and each day only what is new', async () => {
    kubectlGives(wrote);
    const first = await run(contextWith(files, '2026-12-29T06:20:00Z'));
    expect(first).toEqual({ kind: 'message', text: expect.stringContaining('FIRST') });
    expect(JSON.stringify(first)).not.toContain('NINE DAYS AGO');
    expect(readFileSync(join(folder, 'asked'), 'utf8')).toBe(
      'exec -n dotslash-dev deploy/dotslash-dev -- cat /app/data/contacts.jsonl\n',
    );

    expect(await run(contextWith(files, '2026-12-30T06:20:00Z'))).toEqual({ kind: 'silent' });

    kubectlGives(wrote + line('2026-12-30T09:00:00Z', 'SECOND'));
    const next = await run(contextWith(files, '2026-12-31T06:20:00Z'));
    expect(next).toEqual({
      kind: 'message',
      text: expect.stringMatching(/1 new message[^s][\s\S]*SECOND/),
    });
  });

  it('says it again on a retry, which may be there because the first message was never stored', async () => {
    kubectlGives(wrote);
    const first = await run(contextWith(files, '2026-12-29T06:20:00Z'));
    expect(await run(contextWith(files, '2026-12-29T06:21:00Z'))).toEqual(first);
    expect(await run(contextWith(files, '2026-12-29T07:15:00Z'))).toEqual(first);
    expect(await run(contextWith(files, '2026-12-30T06:20:00Z'))).toEqual({ kind: 'silent' });
  });

  it('fails when the file cannot be read, and skips nobody because of it', async () => {
    kubectlGives(wrote, 1);
    await expect(run(contextWith(files, '2026-12-29T06:20:00Z'))).rejects.toThrow('Command failed');
    expect(files.has(PROGRESS_FILE)).toBe(false);
  });

  it('fails when its own progress cannot be read', async () => {
    kubectlGives(wrote);
    files.set(PROGRESS_FILE, 'zzz');
    await expect(run(contextWith(files, '2026-12-29T06:20:00Z'))).rejects.toThrow(PROGRESS_FILE);
  });
});
