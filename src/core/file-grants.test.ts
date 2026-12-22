import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parseFileGrants } from './file-grants.js';

const read = (path: string) => parseFileGrants({ read: [path], write: [] });
const write = (path: string) => parseFileGrants({ read: [], write: [path] });

describe('parseFileGrants', () => {
  it('reads a trailing slash as a directory and lists reads before writes', () => {
    expect(
      parseFileGrants({
        read: ['~/dev/notes/remotevault/learning/'],
        write: ['~/.cache/reclaw/seen.txt'],
      }),
    ).toEqual({
      ok: true,
      value: [
        { path: 'dev/notes/remotevault/learning', kind: 'directory', access: 'read' },
        { path: '.cache/reclaw/seen.txt', kind: 'file', access: 'write' },
      ],
    });
  });

  it.each([
    '~/.ssh/id_ed25519',
    '~/.config/sops/age/keys.txt',
    '~/.claude/.credentials.json',
    '~/.pi/agent/auth.json',
    '~/.git-credentials',
    '~/.dotfiles/',
    '~/.dotfiles/secrets/',
    '~/.dotfiles/claude/',
    '~/.dotfiles/docs/',
    '~/.dotfiles/k8s/terraform-homelab/',
    '~/dev/notes/remotevault/.git/config',
    '~/.cache/reclaw/.hidden',
    '~/.cache/reclawed/x',
    '~/',
    '~/dev/../.ssh/id_ed25519',
    '~/dev//notes',
    '/etc/shadow',
    'dev/notes',
  ])('refuses to grant %s, for reading or writing', (path) => {
    expect(read(path).ok).toBe(false);
    expect(write(path).ok).toBe(false);
  });

  it.each([
    '~/dev/notes/remotevault/',
    '~/.cache/reclaw/',
    '~/dev/claude-plugins/reclaw/src/main.ts',
    '~/dev/claude-plugins/reclaw/workspace/skills/',
    '~/.dotfiles/roles/',
  ])('may let a run read %s but never change it', (path) => {
    expect(read(path).ok).toBe(true);
    expect(write(path).ok).toBe(false);
  });

  it('only ever grants writing below the cache or the notes (property)', () => {
    const segment = fc.constantFrom(
      'dev',
      'notes',
      'remotevault',
      '.cache',
      'reclaw',
      '..',
      'a',
      '',
    );
    fc.assert(
      fc.property(fc.array(segment, { maxLength: 7 }), (segments) => {
        const parsed = write(`~/${segments.join('/')}`);
        if (!parsed.ok) return;
        for (const { path } of parsed.value) {
          expect(path).toMatch(/^(dev\/notes\/remotevault|\.cache\/reclaw)\/./);
          expect(path.split('/')).not.toContain('..');
        }
      }),
      { numRuns: 2000 },
    );
  });
});
