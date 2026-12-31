// ─── tmux adapter ─────────────────────────────────────────────────────────────
//
// Talks to the tmux server of the user this process runs as, through the tmux client.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { errorMessage } from '../core/error-message.js';
import { PANE_FORMAT, type Tmux, type TmuxFailure, parsePanes } from '../core/tmux-pane.js';
import { type Result, err, ok } from '../core/types.js';

const TIMEOUT_MS = 5_000;
/** A buffer of its own: the user's last copy stays what it is. */
const BUFFER = 'reclaw';

/**
 * The socket of the default server. tmux puts it under TMUX_TMPDIR, which NixOS sets to the
 * runtime directory for shells and not for services, or under /tmp.
 */
export function defaultTmuxSocket(
  env: Readonly<Record<string, string | undefined>>,
  exists: (path: string) => boolean = existsSync,
): string {
  const socketIn = (dir: string): string => join(dir, `tmux-${userInfo().uid}`, 'default');
  const places = [env.TMUX_TMPDIR, env.XDG_RUNTIME_DIR, '/tmp', tmpdir()]
    .filter((dir): dir is string => dir !== undefined && dir !== '')
    .map(socketIn);
  return places.find(exists) ?? socketIn('/tmp');
}

/** Without a server there is no socket, or one that a server left behind. Any other reason is told as it is. */
const failureOf = (detail: string): TmuxFailure =>
  /no server running|\((?:No such file or directory|Connection refused)\)/i.test(detail)
    ? { kind: 'not-running' }
    : { kind: 'failed', detail };

/** Runs one tmux command, with `input` on its standard input. */
function run(
  socket: string,
  args: readonly string[],
  input = '',
): Promise<Result<string, TmuxFailure>> {
  return new Promise((resolve) => {
    // -u: without it, a client that does not know its terminal answers "_" for every sign.
    const child = spawn('tmux', ['-u', '-S', socket, ...args], { timeout: TIMEOUT_MS });
    const out: Buffer[] = [];
    const errors: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => errors.push(chunk));
    child.on('error', (thrown) => resolve(err({ kind: 'failed', detail: errorMessage(thrown) })));
    child.on('close', (code, signal) => {
      if (code === 0) return resolve(ok(Buffer.concat(out).toString('utf8')));
      const said = Buffer.concat(errors).toString('utf8').trim();
      resolve(err(failureOf(said || `it ended with ${signal ?? code}`)));
    });
    // A tmux that ended before it read its input says why by its exit code.
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

const done = (answer: Result<string, TmuxFailure>): Result<void, TmuxFailure> =>
  answer.ok ? ok(undefined) : answer;

/** `socket`: asked for on each call, because a tmux can start after this process. */
export function createTmux(socket: () => string): Tmux {
  return {
    panes: async () => {
      const answer = await run(socket(), ['list-panes', '-a', '-F', PANE_FORMAT]);
      if (!answer.ok) return answer;
      const panes = parsePanes(answer.value);
      return panes.ok
        ? panes
        : err({ kind: 'failed', detail: `a pane that cannot be read: ${panes.error}` });
    },
    capture: (id) => run(socket(), ['capture-pane', '-e', '-p', '-t', id]),
    paste: async (id, text) =>
      done(
        await run(
          socket(),
          [
            ...['copy-mode', '-q', '-t', id, ';'],
            ...['load-buffer', '-b', BUFFER, '-', ';'],
            // -p: as a paste, when the program wants to know. -r: line breaks stay line breaks.
            ...['paste-buffer', '-p', '-r', '-d', '-b', BUFFER, '-t', id],
          ],
          text,
        ),
      ),
    pressEnter: async (id) => done(await run(socket(), ['send-keys', '-t', id, 'Enter'])),
    pressArrows: async (id, down) => {
      if (down === 0) return ok(undefined);
      const times = String(Math.abs(down));
      return done(
        await run(socket(), ['send-keys', '-t', id, '-N', times, down > 0 ? 'Down' : 'Up']),
      );
    },
  };
}
