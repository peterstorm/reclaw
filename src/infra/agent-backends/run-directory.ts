/**
 * The files one agent run needs beside its flags (FileBackend): read its context, write what the
 * backend planned into a private directory, and remove that when the run is over.
 */

import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { errorMessage } from '../../core/error-message.js';
import type { ContextFile, FileBackend, LaunchOptions, LaunchPlan } from './types.js';

/** A context file is optional: only its absence is ignored. */
async function readContextFile(cwd: string, path: string): Promise<readonly ContextFile[]> {
  try {
    return [{ path, text: await readFile(join(cwd, path), 'utf8') }];
  } catch (e) {
    if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return [];
    throw e;
  }
}

/**
 * PATH with each entry that leads into the Nix store replaced by where it leads. A sandbox that
 * hides /run hides /run/current-system/sw/bin too, but not the store.
 */
export async function resolveStorePath(path: string): Promise<string> {
  const entries = await Promise.all(
    path.split(':').map(async (entry) => {
      // unread-failure: an entry that does not exist is one the shell skips too.
      const target = await realpath(entry).catch(() => entry);
      return target.startsWith('/nix/store/') ? target : entry;
    }),
  );
  return [...new Set(entries)].join(':');
}

/** `remove` never rejects. */
type OpenRunDirectory = Readonly<{ plan: LaunchPlan; remove: () => Promise<void> }>;

/** Throws when a file cannot be read or written; then nothing is left behind. */
export async function openRunDirectory(
  backend: FileBackend,
  cwd: string,
  options: Omit<LaunchOptions, 'runDirectory' | 'context'>,
): Promise<OpenRunDirectory> {
  const context = (
    await Promise.all(backend.contextFiles.map((path) => readContextFile(cwd, path)))
  ).flat();
  // mkdtemp makes it private to the user: the files hold the prompt and the personality.
  const runDirectory = await mkdtemp(join(tmpdir(), `reclaw-${backend.name}-`));
  // A run that is over stays over: failing it here would drop its answer and run it again.
  const remove = () =>
    rm(runDirectory, { recursive: true, force: true }).catch((e: unknown) =>
      console.error(`[runner] could not remove ${runDirectory}: ${errorMessage(e)}`),
    );
  try {
    const plan = backend.planLaunch({ ...options, runDirectory, context });
    for (const [name, contents] of Object.entries(plan.files)) {
      const path = join(runDirectory, name);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, contents, { mode: 0o600 });
    }
    return { plan, remove };
  } catch (e) {
    await remove();
    throw e;
  }
}
