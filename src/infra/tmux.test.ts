import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type Pane, type PaneId, type TypedText, parseTypedText } from '../core/tmux-pane.js';
import { createTmux, defaultTmuxSocket } from './tmux.js';

const text = (said: string): TypedText => {
  const typed = parseTypedText(said);
  if (!typed.ok) throw new Error(typed.error);
  return typed.value;
};

const name = `tmux-${userInfo().uid}/default`;

describe('defaultTmuxSocket', () => {
  it('is the first that is there', () => {
    const env = { TMUX_TMPDIR: '/a', XDG_RUNTIME_DIR: '/b' };
    expect(defaultTmuxSocket(env, () => true)).toBe(`/a/${name}`);
    expect(defaultTmuxSocket(env, (path) => path.startsWith('/b'))).toBe(`/b/${name}`);
    expect(defaultTmuxSocket({ TMUX_TMPDIR: '' }, () => true)).toBe(`/tmp/${name}`);
    expect(defaultTmuxSocket(env, () => false)).toBe(`/tmp/${name}`);
  });
});

describe('without a server', () => {
  it('says that none is running', async () => {
    if (spawnSync('tmux', ['-V']).error !== undefined) return;
    const tmux = createTmux(() => '/nonexistent/socket');
    expect(await tmux.panes()).toEqual({ ok: false, error: { kind: 'not-running' } });
  });
});

/** A server of its own, so no real pane is touched. A machine without tmux skips it. */
describe.skipIf(spawnSync('tmux', ['-V']).error !== undefined)('a real tmux', () => {
  const dir = mkdtempSync(join(tmpdir(), 'reclaw-tmux-'));
  const socket = join(dir, 'socket');
  const own = (...args: string[]) =>
    execFileSync('tmux', ['-u', '-S', socket, '-f', '/dev/null', ...args]).toString();
  const tmux = createTmux(() => socket);

  const only = async (): Promise<Pane> => {
    const panes = await tmux.panes();
    const [pane] = panes.ok ? panes.value : [];
    if (pane === undefined) throw new Error('no pane');
    return pane;
  };
  const shows = async (text: string, id: PaneId): Promise<void> => {
    await vi.waitFor(
      async () =>
        expect(await tmux.capture(id)).toMatchObject({ value: expect.stringContaining(text) }),
      { timeout: 5_000, interval: 50 },
    );
  };

  beforeAll(async () => {
    // Shows what it is sent, with control characters made visible.
    own('new-session', '-d', '-s', 'ein Büro', '-x', '80', '-y', '20', '-c', dir, 'cat -v');
    own('select-pane', '-T', '✳ A name');
    // tmux starts it through a shell, which is what runs in the pane until then.
    await vi.waitFor(async () => expect((await only()).command).toBe('cat'), { timeout: 5_000 });
  });
  afterAll(() => {
    own('kill-server');
    rmSync(dir, { recursive: true, force: true });
  });

  it('lists its panes, with every sign in their names', async () => {
    expect(await only()).toMatchObject({
      id: '%0',
      session: 'ein Büro',
      window: 0,
      index: 0,
      command: 'cat',
      directory: dir,
      title: '✳ A name',
    });
  });

  it('types text and presses Enter, also when the pane was scrolled', async () => {
    const { id } = await only();
    own('copy-mode', '-t', id);
    expect(await tmux.paste(id, text('grüße ✳ $HOME; #{x}'))).toEqual({
      ok: true,
      value: undefined,
    });
    expect(own('display-message', '-p', '-t', id, '#{pane_in_mode}').trim()).toBe('0');
    expect(await tmux.pressEnter(id)).toEqual({ ok: true, value: undefined });
    await shows('$HOME; #{x}\n', id);
  });

  it('marks a paste, and keeps its line breaks', async () => {
    // It asks for marked pastes, as the agents do, and shows each key as it comes.
    const asks = "stty raw -echo; printf '\\033[?2004hready'; exec cat -v";
    const id = own('new-window', '-d', '-P', '-F', '#{pane_id}', asks).trim() as PaneId;
    await shows('ready', id);
    await tmux.paste(id, text('one\ntwo'));
    await shows('^[[201~', id);
    const shown = await tmux.capture(id);
    own('kill-window', '-t', id);
    expect(shown).toMatchObject({
      value: expect.stringMatching(/\^\[\[200~one\n\s*two\^\[\[201~/),
    });
  });

  it('presses the arrows, as often and where it is told', async () => {
    const id = own('new-window', '-d', '-P', '-F', '#{pane_id}', 'stty -echo; exec cat -v').trim();
    const pane = id as PaneId;
    await vi.waitFor(() =>
      expect(own('display-message', '-p', '-t', id, '#{pane_current_command}').trim()).toBe('cat'),
    );
    expect(await tmux.pressArrows(pane, 0)).toEqual({ ok: true, value: undefined });
    await tmux.pressArrows(pane, 3);
    await tmux.pressArrows(pane, -2);
    await tmux.pressEnter(pane);
    await shows('^[[B^[[B^[[B^[[A^[[A\n', pane);
    own('kill-window', '-t', id);
  });

  it('lists a pane whose directory has a tab and a line break in its name', async () => {
    const odd = join(dir, 'a\tb\nc');
    mkdirSync(odd);
    const id = own('new-window', '-d', '-P', '-F', '#{pane_id}', '-c', odd, 'cat').trim();
    await vi.waitFor(async () => {
      const panes = await tmux.panes();
      expect(panes.ok && panes.value.find((pane) => pane.id === id)?.directory).toBe(
        join(dir, 'a b c'),
      );
    }, 5_000);
    own('kill-window', '-t', id);
  });

  it("leaves the user's own copy as it was", async () => {
    own('set-buffer', 'my copy');
    await tmux.paste((await only()).id, text('x'));
    expect(own('show-buffer')).toBe('my copy');
  });

  it('says why it failed', async () => {
    const pane = await only();
    const gone = { ...pane, id: '%99' as Pane['id'] };
    for (const answer of [
      await tmux.capture(gone.id),
      await tmux.paste(gone.id, text('x')),
      await tmux.pressEnter(gone.id),
    ]) {
      expect(answer).toEqual({
        ok: false,
        error: { kind: 'failed', detail: expect.stringContaining("can't find pane") },
      });
    }
  });
});

describe('without tmux', () => {
  it('says that it cannot be started', async () => {
    vi.stubEnv('PATH', '/nonexistent');
    const answer = await createTmux(() => '/nonexistent/socket').panes();
    vi.unstubAllEnvs();
    expect(answer).toMatchObject({ ok: false, error: { kind: 'failed' } });
  });
});
