/**
 * dotslash.dev contacts: tells the user on Telegram who wrote through the site's contact form.
 *
 * The imperative shell around `src/core/dotslash-contacts.ts`: read the file from the pod, and keep
 * how much of it was reported. A file or a progress that cannot be read fails the run, and BullMQ
 * retries it: silence always means that nobody wrote.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  READ_COMMAND,
  report,
  serializeProgress,
  startingMark,
} from '../../src/core/dotslash-contacts.js';
import type { ScriptContext, ScriptOutcome } from '../../src/core/script-skill.js';

export const PROGRESS_FILE = 'progress.json';

const readContacts = async (): Promise<string> => {
  const [program = '', ...args] = READ_COMMAND.split(' ');
  const { stdout } = await promisify(execFile)(program, args, {
    timeout: 30_000,
    maxBuffer: 256 * 1024 * 1024,
  });
  return stdout;
};

export const run = async ({ stateDir, now }: ScriptContext): Promise<ScriptOutcome> => {
  const start = startingMark(await stateDir.readFile(PROGRESS_FILE), now());
  if (!start.ok) throw new Error(`${PROGRESS_FILE}: ${start.error}`);

  const { message, end } = report(await readContacts(), start.value);
  await stateDir.writeFileAtomic(PROGRESS_FILE, serializeProgress(now(), start.value, end));
  return message === null ? { kind: 'silent' } : { kind: 'message', text: message };
};
