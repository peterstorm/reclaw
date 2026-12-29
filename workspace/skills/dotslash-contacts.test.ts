import { describe, expect, it, vi } from 'vitest';
import type { ScriptContext } from '../../src/core/script-skill.js';
import type { SkillId } from '../../src/core/types.js';
import { CURSOR_FILE, type FetchContacts, createDotslashContacts } from './dotslash-contacts.js';

const line = (timestamp: string, message: string): string =>
  JSON.stringify({ email: 'ann@example.com', message, timestamp, ip: '203.0.113.7' });

const contextWith = (files: Map<string, string>): ScriptContext => ({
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
  now: () => new Date('2026-12-29T07:20:00.000Z'),
});

const runWith = (files: Map<string, string>, fetchContacts: FetchContacts) =>
  createDotslashContacts(fetchContacts).run(contextWith(files));

describe('dotslash.dev contacts (script)', () => {
  const stored = [
    line('2026-12-20T10:00:00.000Z', 'EIGHT DAYS AGO'),
    line('2026-12-28T10:00:00.000Z', 'FIRST'),
    line('2026-12-29T01:00:00.000Z', 'SECOND'),
  ].join('\n');

  it('reports the last week on its first run, and nobody twice', async () => {
    const files = new Map<string, string>();
    const first = await runWith(files, async () => stored);
    expect(first).toEqual({
      kind: 'message',
      text: expect.stringMatching(/2 new[\s\S]*FIRST[\s\S]*SECOND/),
    });
    expect(JSON.stringify(first)).not.toContain('EIGHT DAYS AGO');
    expect(files.get(CURSOR_FILE)).toBe('2026-12-29T01:00:00.000Z');

    expect(await runWith(files, async () => stored)).toEqual({ kind: 'silent' });

    const later = `${stored}\n${line('2026-12-29T06:00:00.000Z', 'THIRD')}`;
    const next = await runWith(files, async () => later);
    expect(next).toEqual({ kind: 'message', text: expect.stringContaining('THIRD') });
    expect(JSON.stringify(next)).not.toContain('SECOND');
  });

  it('fails when the file cannot be read, and skips nobody because of it', async () => {
    const files = new Map([[CURSOR_FILE, '2026-12-28T00:00:00.000Z']]);
    await expect(runWith(files, () => Promise.reject(new Error('no pod')))).rejects.toThrow(
      'no pod',
    );
    expect(files.get(CURSOR_FILE)).toBe('2026-12-28T00:00:00.000Z');
  });

  it('warns about a line it cannot read, without repeating it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const outcome = await runWith(new Map(), async () => `SECRET {\n${stored}`);
    expect(outcome.kind).toBe('message');
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(warn.mock.calls)).not.toContain('SECRET');
    warn.mockRestore();
  });
});
