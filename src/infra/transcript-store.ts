// ─── Shared transcript storage & atomic cache I/O ─────────────────────────────
//
// Owns Claude/Pi transcript directory resolution, recent `.jsonl` discovery,
// ENOENT checks, and atomic 0o600 cache file writes so cortex-usefulness and
// evolve-digest stay in lockstep.

import { randomUUID } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { mkdir, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { errorMessage } from '../core/error-message.js';
import { derivePiTranscriptDirectory, mangleCwd, manglePiCwd } from './cortex-extract.js';

export function isMissingPath(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

export type TranscriptDirectoriesOptions = Readonly<{
  readonly workspacePath: string;
  readonly homeDir: string;
  /** Overrides Pi's session directory; defaults to PI_CODING_AGENT_SESSION_DIR when homeDir is the real home. */
  readonly piSessionDir?: string;
}>;

export function resolveTranscriptDirectories(
  options: TranscriptDirectoriesOptions,
): Readonly<{ readonly claudeDir: string; readonly piDir: string }> {
  const claudeDir = join(options.homeDir, '.claude', 'projects', mangleCwd(options.workspacePath));
  const envPiDir =
    options.homeDir === homedir() ? process.env.PI_CODING_AGENT_SESSION_DIR?.trim() : undefined;
  const sessionOverride =
    options.piSessionDir ?? (envPiDir !== undefined && envPiDir !== '' ? envPiDir : undefined);
  const piDir =
    sessionOverride !== undefined
      ? sessionOverride
      : options.homeDir === homedir()
        ? derivePiTranscriptDirectory(options.workspacePath, undefined)
        : join(options.homeDir, '.pi', 'agent', 'sessions', manglePiCwd(options.workspacePath));
  return { claudeDir, piDir };
}

export type FindRecentJsonlOptions = Readonly<{
  readonly sinceMs: number;
  readonly recursive: boolean;
  /** When true, non-ENOENT directory read failures rethrow instead of reporting via `onWarning`. */
  readonly rethrowDirectoryErrors?: boolean;
  readonly onWarning?: (message: string) => void;
}>;

const compareDirents = (a: Dirent, b: Dirent): number =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

/** Discover `.jsonl` files under `directory` whose mtime is at or after `sinceMs`. */
export async function findRecentJsonlFiles(
  directory: string,
  options: FindRecentJsonlOptions,
): Promise<readonly string[]> {
  let entries: readonly Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isMissingPath(error)) return [];
    if (options.rethrowDirectoryErrors === true) throw error;
    options.onWarning?.(
      `transcript directory not readable, skipped: ${directory} (${errorMessage(error)})`,
    );
    return [];
  }

  const files: string[] = [];
  for (const entry of [...entries].sort(compareDirents)) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (options.recursive) {
        files.push(...(await findRecentJsonlFiles(path, options)));
      }
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
    try {
      const stats = await stat(path);
      if (stats.isFile() && stats.mtimeMs >= options.sinceMs) files.push(path);
    } catch (error) {
      if (isMissingPath(error)) continue;
      options.onWarning?.(`transcript stat failed, skipped: ${path} (${errorMessage(error)})`);
    }
  }
  return files;
}

/** Write a cache file atomically with mode 0o600, cleaning up the temp file on failure. */
export async function writeFileAtomic(path: string, contents: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tempPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, contents, { encoding: 'utf8', mode: 0o600 });
    await rename(tempPath, path);
  } catch (error) {
    await unlink(tempPath).catch(() => {
      // unread-failure: best-effort cleanup of temp file before rethrowing the write/rename error.
    });
    throw error;
  }
}
