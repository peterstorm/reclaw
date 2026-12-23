import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { type GmailLogin, gmailLoginSchema } from '../core/gmail-login.js';

export const GMAIL_LOGIN_PATH = join(homedir(), '.local/state/reclaw/gmail/login.json');

/** The stored login, or null when there is none or the file is not one. */
export async function readGmailLogin(path: string): Promise<GmailLogin | null> {
  try {
    const raw: unknown = JSON.parse(await readFile(path, 'utf8'));
    return gmailLoginSchema.safeParse(raw).data ?? null;
  } catch {
    return null;
  }
}

/** Replace the stored login atomically. Only the owner can read the file and its directory. */
export async function saveGmailLogin(path: string, login: GmailLogin): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}`;
  try {
    await writeFile(temporary, JSON.stringify(login), { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}
