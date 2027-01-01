import { describe, expect, it } from 'vitest';
import { runsSandboxed, sandboxArgv, sandboxInstructions } from './agent-sandbox.js';
import { parseFileGrants } from './file-grants.js';

const LAYOUT = {
  home: '/home/u',
  homeSource: '/tmp/run/home',
  egressSocket: '/tmp/run/egress.sock',
  path: '/nix/store/a/bin',
  systemProfile: '/nix/store/sys',
  mounts: [
    { source: '/home/u/notes', target: '/home/u/notes', access: 'read' },
    { source: '/home/u/notes/log', target: '/home/u/notes/log', access: 'write' },
  ],
} as const;

describe('runsSandboxed', () => {
  it.each(['claude', 'pi', 'agy'] as const)('%s runs inside the outer sandbox', (backend) => {
    expect(runsSandboxed(backend)).toBe(true);
  });
});

describe('sandboxArgv', () => {
  const argv = sandboxArgv(LAYOUT, ['claude', '-p']);

  it('ends with the agent command, unchanged', () => {
    expect(argv.slice(-3)).toEqual(['sandbox', 'claude', '-p']);
  });

  it('mounts read grants read-only, and in the order given, after the home', () => {
    const line = argv.join(' ');
    const home = line.indexOf('--bind /tmp/run/home /home/u');
    const read = line.indexOf('--ro-bind /home/u/notes /home/u/notes');
    const write = line.indexOf('--bind /home/u/notes/log /home/u/notes/log');
    expect(home).toBeGreaterThan(-1);
    expect(read).toBeGreaterThan(home);
    expect(write).toBeGreaterThan(read);
  });

  it('drops the variables that lead to the host systemd manager', () => {
    expect(argv.join(' ')).toContain('--unsetenv XDG_RUNTIME_DIR');
    expect(argv.join(' ')).toContain('--unsetenv DBUS_SESSION_BUS_ADDRESS');
  });

  it('mounts /etc/hosts, which agy needs to bind its embedded server to localhost', () => {
    expect(argv.join(' ')).toContain('--ro-bind-try /etc/hosts /etc/hosts');
  });
});

describe('sandboxInstructions', () => {
  it('names what the run can read and change', () => {
    const grants = parseFileGrants({
      read: ['~/dev/notes/remotevault/learning/'],
      write: ['~/.cache/reclaw/seen.txt'],
    });
    if (!grants.ok) throw new Error(grants.error);
    const text = sandboxInstructions(grants.value);
    expect(text).toContain('You can change: ~/.cache/reclaw/seen.txt.');
    expect(text).toContain('not change: ~/dev/notes/remotevault/learning/,');
  });
});
