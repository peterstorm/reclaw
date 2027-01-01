/**
 * The files one agent run needs beside its flags (FileBackend): read its context, write what the
 * backend planned into a private directory, and remove that when the run is over. A run in Reclaw's
 * outer sandbox reads no host context, memory or git paths.
 */

import type { Stats } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { errorMessage } from '../../core/error-message.js';
import { isMissingPath } from '../transcript-store.js';
import type { ContextFile, FileBackend, LaunchOptions, LaunchPlan } from './types.js';

/**
 * Pure: the git directory named by a `.git` pointer file's `gitdir:` line, or
 * null when that line is absent or names no path.
 */
export function parseGitDirPointer(content: string): string | null {
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('gitdir:')) continue;
    const target = trimmed.slice('gitdir:'.length).trim();
    return target === '' ? null : target;
  }
  return null;
}

/** A missing `.git` entry means this directory is not a repository root: keep walking. */
async function lstatOrMissing(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch (error) {
    if (isMissingPath(error)) return null;
    throw error;
  }
}

/**
 * Collect a git directory and, when it differs, its real path. A path whose real
 * path cannot be resolved is kept unresolved rather than dropped.
 */
async function collectGitDirectory(paths: string[], path: string): Promise<void> {
  if (path === '') return;
  paths.push(path);
  // unread-failure: an unresolved real path is unknown; the path itself still names the git dir.
  const resolved = await realpath(path).catch(() => null);
  if (resolved !== null && resolved !== path) paths.push(resolved);
}

/** A linked worktree shares the repository of its `commondir` file, when it has one. */
async function collectCommonGitDirectory(paths: string[], worktreeGitDir: string): Promise<void> {
  let content: string;
  try {
    content = await readFile(join(worktreeGitDir, 'commondir'), 'utf8');
  } catch (error) {
    if (isMissingPath(error)) return;
    throw error;
  }
  const target = content.trim();
  if (target !== '') await collectGitDirectory(paths, resolve(worktreeGitDir, target));
}

/**
 * Resolve the git directories enclosing `cwd`: a repository's `.git` directory, or
 * a linked worktree's gitdir plus its shared repository gitdir. Returns the
 * deduplicated list, or [] outside a repository.
 */
export async function resolveGitDirectories(cwd: string): Promise<readonly string[]> {
  const paths: string[] = [];
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const gitPath = join(dir, '.git');
    const stats = await lstatOrMissing(gitPath);
    if (stats === null) {
      if (dirname(dir) === dir) break;
      continue;
    }
    if (stats.isDirectory()) {
      await collectGitDirectory(paths, gitPath);
      break;
    }
    if (stats.isFile()) {
      const pointer = parseGitDirPointer(await readFile(gitPath, 'utf8'));
      if (pointer !== null) {
        const worktreeGitDir = resolve(dir, pointer);
        await collectGitDirectory(paths, worktreeGitDir);
        await collectCommonGitDirectory(paths, worktreeGitDir);
        break;
      }
    }
    if (dirname(dir) === dir) break;
  }
  return [...new Set(paths)];
}

/** A context file is optional: only its absence is ignored. */
async function readContextFile(cwd: string, path: string): Promise<readonly ContextFile[]> {
  try {
    return [{ path, text: await readFile(join(cwd, path), 'utf8') }];
  } catch (e) {
    if (isMissingPath(e)) return [];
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
type OpenRunDirectory = Readonly<{
  plan: LaunchPlan;
  runDirectory: string;
  remove: () => Promise<void>;
}>;

type HostContext = Readonly<{
  contextFiles: readonly (readonly ContextFile[])[];
  gitDirectories: readonly string[];
  canonicalCwd: string | null;
}>;

async function readHostContext(
  backend: FileBackend,
  cwd: string,
  resolvedCwd: string,
): Promise<HostContext> {
  // unread-failure: an unresolved real path keeps the lexical workspace path alone.
  const canonicalCwdPromise = realpath(resolvedCwd).catch(() => null);
  const [contextFiles, gitDirectories, canonicalCwd] = await Promise.all([
    Promise.all(backend.contextFiles.map((path) => readContextFile(cwd, path))),
    resolveGitDirectories(resolvedCwd),
    canonicalCwdPromise,
  ]);
  return { contextFiles, gitDirectories, canonicalCwd };
}

const configHomeOf = (home: string, xdgConfigHome: string | undefined): string =>
  xdgConfigHome !== undefined && isAbsolute(xdgConfigHome) ? xdgConfigHome : join(home, '.config');

async function writePlanFiles(
  runDirectory: string,
  files: Readonly<Record<string, string>>,
): Promise<void> {
  for (const [name, contents] of Object.entries(files)) {
    const path = join(runDirectory, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, contents, { mode: 0o600 });
  }
}

/** Throws when a file cannot be read or written; then nothing is left behind. */
export async function openRunDirectory(
  backend: FileBackend,
  cwd: string,
  options: Omit<
    LaunchOptions,
    'runDirectory' | 'configHome' | 'context' | 'cwd' | 'gitDirectories'
  >,
): Promise<OpenRunDirectory> {
  const home = homedir();
  const resolvedCwd = resolve(cwd);
  const sandboxed = options.isolation === 'outer-sandbox';
  const configHome = configHomeOf(home, process.env.XDG_CONFIG_HOME);
  // A sandboxed run gets no host context, memory or git paths, and its cwd is the sandbox home.
  const host = sandboxed
    ? { contextFiles: [], gitDirectories: [], canonicalCwd: null }
    : await readHostContext(backend, cwd, resolvedCwd);
  const writableExtras = [
    ...(host.canonicalCwd !== null && host.canonicalCwd !== resolvedCwd ? [host.canonicalCwd] : []),
    ...host.gitDirectories,
  ];
  const context = host.contextFiles.flat();
  // mkdtemp makes it private to the user: the files hold the prompt and the personality.
  const runDirectory = await mkdtemp(join(tmpdir(), `reclaw-${backend.name}-`));
  // A run that is over stays over: failing it here would drop its answer and run it again.
  const remove = () =>
    rm(runDirectory, { recursive: true, force: true }).catch((e: unknown) =>
      console.error(`[runner] could not remove ${runDirectory}: ${errorMessage(e)}`),
    );
  try {
    const plan = backend.planLaunch({
      ...options,
      runDirectory,
      configHome,
      context,
      cwd: sandboxed ? home : resolvedCwd,
      gitDirectories: writableExtras,
    });
    await writePlanFiles(runDirectory, plan.files);
    return { plan, runDirectory, remove };
  } catch (e) {
    await remove();
    throw e;
  }
}
