/**
 * Food plan: burgers for Friday, one dish for Saturday and Sunday, and when to have it delivered.
 * This file only wires the adapters; `src/orchestration/food-plan.ts` says what a run does.
 */

import type { ScriptContext, ScriptOutcome } from '../../src/core/script-skill.js';
import { withFoodPorts } from '../../src/infra/food-ports.js';
import { runFoodPlan } from '../../src/orchestration/food-plan.js';

export const run = ({ now }: ScriptContext): Promise<ScriptOutcome> =>
  withFoodPorts(runFoodPlan, now);
