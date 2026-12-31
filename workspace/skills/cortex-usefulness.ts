/**
 * Cortex usefulness signal: bumps memories the assistant actually used, and warns when the
 * usefulness or recall signal silently breaks. `src/core/cortex-usefulness.ts` holds the
 * decisions; `src/infra/cortex-usefulness.ts` does the I/O.
 */

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ScriptContext, ScriptOutcome } from '../../src/core/script-skill.js';
import { runCortexUsefulness } from '../../src/infra/cortex-usefulness.js';

export const run = (context: ScriptContext): Promise<ScriptOutcome> => {
  const configured = process.env.WORKSPACE_PATH?.trim();
  return runCortexUsefulness({
    workspacePath:
      configured !== undefined && configured !== ''
        ? configured
        : join(dirname(fileURLToPath(import.meta.url)), '..'),
    now: context.now,
  });
};
