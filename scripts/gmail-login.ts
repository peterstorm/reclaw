#!/usr/bin/env bun
/**
 * Log in to Gmail for /mail (read-only). Run it in a terminal on the homelab:
 *
 *   cd ~/dev/claude-plugins/reclaw && bun scripts/gmail-login.ts
 *
 * Open the printed address in any browser and approve. Google then redirects to 127.0.0.1, which
 * is this machine only when the browser runs here. Elsewhere the page does not load: copy its
 * address from the address bar and paste it into this terminal. Do not send that address through
 * Telegram; it holds a login code.
 *
 * Google ends a login of an app in "Testing" mode after 7 days; run this again then. The OAuth
 * client comes from GMAIL_CLIENT_ID and GMAIL_CLIENT_SECRET, or else from the sops secrets.
 */

import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline/promises';
import {
  type GmailOAuthClient,
  consentUrl,
  parseLoginGrant,
  parseLoginRedirect,
} from '../src/core/gmail-login.js';
import { requestGmailToken } from '../src/infra/gmail-client.js';
import { GMAIL_LOGIN_PATH, saveGmailLogin } from '../src/infra/gmail-login-store.js';

const PORT = 8085;
const REDIRECT_URI = `http://127.0.0.1:${PORT}`;

async function setting(variable: string, secret: string): Promise<string> {
  const value = process.env[variable]?.trim();
  if (value) return value;
  const path = `/run/secrets/${secret}`;
  const stored = await readFile(path, 'utf8').then(
    (text) => text.trim(),
    () => fail(`${variable} is not set and ${path} cannot be read.`),
  );
  return stored !== '' ? stored : fail(`${variable} is not set and ${path} is empty.`);
}

function fail(message: string): never {
  console.error(`Login failed: ${message}`);
  process.exit(1);
}

/** The first redirect of this attempt, whether the browser delivers it or it is pasted. */
function awaitLoginCode(state: string): Promise<string> {
  const { promise, resolve } = Promise.withResolvers<string>();
  const accept = (address: string): string => {
    const code = parseLoginRedirect(address, state);
    if (!code.ok) return code.error;
    resolve(code.value);
    return 'Login received. You can close this page.';
  };

  createServer((request, response) => {
    response.setHeader('Content-Type', 'text/plain; charset=utf-8');
    response.end(accept(request.url ?? ''));
  })
    .on('error', ({ code }: NodeJS.ErrnoException) =>
      console.log(`(Cannot listen on port ${PORT}: ${code}. Paste the address instead.)`),
    )
    .listen(PORT, '127.0.0.1');

  createInterface({ input: process.stdin }).on('line', (line) => {
    if (line.trim() !== '') console.log(accept(line));
  });
  return promise;
}

const client: GmailOAuthClient = {
  clientId: await setting('GMAIL_CLIENT_ID', 'reclaw-gmail-client-id'),
  clientSecret: await setting('GMAIL_CLIENT_SECRET', 'reclaw-gmail-client-secret'),
};
const state = randomBytes(24).toString('base64url');
const verifier = randomBytes(48).toString('base64url');
const codeChallenge = createHash('sha256').update(verifier).digest('base64url');

console.log('Open this address in a browser and approve read-only access:\n');
console.log(
  consentUrl({ clientId: client.clientId, redirectUri: REDIRECT_URI, state, codeChallenge }),
);
console.log('\nIf the last page does not load, paste its address here and press Enter:');

const code = await awaitLoginCode(state);
const reply = await requestGmailToken(fetch, client, {
  grant_type: 'authorization_code',
  code,
  code_verifier: verifier,
  redirect_uri: REDIRECT_URI,
});
if (!reply.ok) fail('Google could not be reached.');
const login = parseLoginGrant(reply.value.body);
if (!login.ok) fail(`${login.error} (HTTP ${reply.value.status}).`);

await saveGmailLogin(GMAIL_LOGIN_PATH, login.value);
console.log(`\nLogged in. Saved to ${GMAIL_LOGIN_PATH}. /mail works now, no restart needed.`);
process.exit(0);
