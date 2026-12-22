// ─── File Grants ──────────────────────────────────────────────────────────────
//
// A web-reader skill runs in a sandbox whose home directory is empty. Its YAML names the few
// files and directories it may see, and which of those it may change:
//
//   files:
//     read:  [~/dev/notes/remotevault/learning/]
//     write: [~/.cache/reclaw/tech-digest-seen.txt]
//
// A trailing slash means a directory. Paths are parsed here, once: a grant that names a
// credential store, the vault root or anything outside the home directory never loads.

import { type Result, err, ok } from './types.js';

/** A path under the home directory, relative to it, with no `.`/`..` segment. */
export type HomePath = string & { readonly __brand: 'HomePath' };

export type FileGrant = {
  readonly path: HomePath;
  readonly kind: 'file' | 'directory';
  readonly access: 'read' | 'write';
};

const CACHE = '.cache/reclaw';
const VAULT = 'dev/notes/remotevault';
const STUDY_STATE = `${VAULT}/learning/curriculum/.state`;

/**
 * The parts of the dotfiles that are tracked in git and hold no secrets. Their parents are left out
 * on purpose: claude/ holds live settings, k8s/ Terraform state, docs/ untracked runbooks.
 */
const DOTFILES_READABLE = [
  'benchmarks',
  'claude/project',
  'docs/plans',
  'docs/research',
  'flake.nix',
  'k8s/README.md',
  'k8s/argocd-homelab',
  'lib',
  'machines',
  'roles',
  'scripts',
].map((name) => `.dotfiles/${name}`);

/**
 * The hidden paths a grant may name. Everything else that starts with a dot is refused, because
 * that is where credentials live (.ssh, .config, .claude, .pi) and what tools execute (.git).
 */
const HIDDEN_ALLOWED: Readonly<Record<FileGrant['access'], readonly string[]>> = {
  read: [CACHE, STUDY_STATE, ...DOTFILES_READABLE],
  write: [CACHE, STUDY_STATE],
};

/** What a sandboxed run may change: Reclaw's cache and notes. Never code, config or skills. */
const WRITE_ROOTS: readonly string[] = [CACHE, VAULT];

const isInside = (path: string, root: string): boolean => path.startsWith(`${root}/`);

/** Hidden segments below an allowed root (`…/.cache/reclaw/.git`) are as suspect as any other. */
function namesHiddenPath(path: string, access: FileGrant['access']): boolean {
  const root = HIDDEN_ALLOWED[access].find((r) => path === r || isInside(path, r));
  const rest = root === undefined ? path : path.slice(root.length);
  return rest.split('/').some((segment) => segment.startsWith('.'));
}

function parseFileGrant(raw: string, access: FileGrant['access']): Result<FileGrant, string> {
  const refuse = (why: string) => err(`files.${access}: "${raw}" ${why}`);
  if (!raw.startsWith('~/')) return refuse('must start with "~/"');
  const kind = raw.endsWith('/') ? 'directory' : 'file';
  const path = kind === 'directory' ? raw.slice(2, -1) : raw.slice(2);
  if (path.split('/').some((s) => s === '' || s === '.' || s === '..'))
    return refuse('must be a plain path below the home directory');
  if (namesHiddenPath(path, access))
    return refuse('names a hidden path; those hold credentials and tool configuration');
  // Inside, not at: the vault root carries .git and .obsidian, whose contents get executed.
  if (access === 'write' && !WRITE_ROOTS.some((root) => isInside(path, root)))
    return refuse(`must be inside ${WRITE_ROOTS.map((root) => `~/${root}/`).join(' or ')}`);
  return ok({ path: path as HomePath, kind, access });
}

/** Every grant, reads first, so a writable path inside a readable directory stays writable. */
export function parseFileGrants(raw: {
  readonly read: readonly string[];
  readonly write: readonly string[];
}): Result<readonly FileGrant[], string> {
  const grants: FileGrant[] = [];
  for (const access of ['read', 'write'] as const) {
    for (const entry of raw[access]) {
      const grant = parseFileGrant(entry, access);
      if (!grant.ok) return grant;
      grants.push(grant.value);
    }
  }
  return ok(grants);
}
