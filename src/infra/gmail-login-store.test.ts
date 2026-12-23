import { chmod, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readGmailLogin, saveGmailLogin } from './gmail-login-store.js';

describe('Gmail login store', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'gmail-login-'));
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  it('saves a login only its owner can read, and replaces it', async () => {
    const path = join(root, 'gmail', 'login.json');
    await saveGmailLogin(path, { refreshToken: 'one' });
    await chmod(path, 0o644);
    await saveGmailLogin(path, { refreshToken: 'two' });

    expect(await readGmailLogin(path)).toEqual({ refreshToken: 'two' });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(join(root, 'gmail'))).mode & 0o777).toBe(0o700);
    expect(await readdir(join(root, 'gmail'))).toEqual(['login.json']);
  });

  it('reads a missing or damaged file as no login, and logs why unless it is missing', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const path = join(root, 'login.json');
    expect(await readGmailLogin(path)).toBeNull();
    expect(log).not.toHaveBeenCalled();
    expect(await readGmailLogin(root)).toBeNull();
    expect(log).toHaveBeenLastCalledWith('[gmail] stored login not readable: EISDIR');
    await writeFile(path, '{"refreshToken":""}');
    expect(await readGmailLogin(path)).toBeNull();
    await writeFile(path, 'nope');
    expect(await readGmailLogin(path)).toBeNull();
    expect(log).toHaveBeenLastCalledWith('[gmail] stored login not readable: not JSON');
    log.mockRestore();
  });
});
