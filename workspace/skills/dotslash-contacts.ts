/**
 * dotslash.dev contacts: tells the user on Telegram who wrote through the site's contact form.
 *
 * The imperative shell around `src/core/dotslash-contacts.ts`: read the file from the pod, keep the
 * time of the newest contact reported. A file that cannot be read fails the run, and BullMQ
 * retries it; the cursor then stays where it was, so nothing is skipped.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { contactsMessage, contactsSince, parseContacts } from '../../src/core/dotslash-contacts.js';
import type { ScriptContext, ScriptOutcome, ScriptRun } from '../../src/core/script-skill.js';

export const CURSOR_FILE = 'last-reported.txt';

const FIRST_RUN_LOOKBACK_MS = 7 * 86_400_000;
const READ_FILE = 'exec -n dotslash-dev deploy/dotslash-dev -- cat /app/data/contacts.jsonl'.split(
  ' ',
);

/** The whole contacts.jsonl. Rejects when it cannot be read. */
export type FetchContacts = () => Promise<string>;

const productionFetchContacts: FetchContacts = async () => {
  const { stdout } = await promisify(execFile)('kubectl', READ_FILE, {
    timeout: 30_000,
    maxBuffer: 256 * 1024 * 1024,
  });
  return stdout;
};

export const createDotslashContacts = (
  fetchContacts: FetchContacts = productionFetchContacts,
): { readonly run: ScriptRun } => ({
  run: async ({ stateDir, now }: ScriptContext): Promise<ScriptOutcome> => {
    const stored = (await stateDir.readFile(CURSOR_FILE))?.trim();
    const since = stored || new Date(now().getTime() - FIRST_RUN_LOOKBACK_MS).toISOString();

    const { contacts, warnings } = parseContacts(await fetchContacts());
    for (const warning of warnings) console.warn(warning);
    const { fresh, cursor } = contactsSince(contacts, since);

    const text = contactsMessage(fresh);
    if (text === null || cursor === null) return { kind: 'silent' };
    await stateDir.writeFileAtomic(CURSOR_FILE, cursor);
    return { kind: 'message', text };
  },
});

export const { run } = createDotslashContacts();
