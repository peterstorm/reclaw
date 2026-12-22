import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { primaryTarget } from '../core/backend-fallback.js';
import { parseSkillConfig } from '../core/skill-config.js';

// The real skill files, parsed as the runtime parses them. A scheduled skill with no fallback on
// another backend fails its whole job when the one it runs on is down: on 2026-11-26 the learn
// skills had none while Pi's desktop was off, and after AGENT_BACKEND went back to claude every
// `fallback: claude` was inert.

const SKILLS_DIR = join(import.meta.dirname, '../../workspace/skills');

const scheduledPromptSkills = readdirSync(SKILLS_DIR)
  .filter((file) => file.endsWith('.yaml'))
  .flatMap((file) => {
    const parsed = parseSkillConfig(readFileSync(join(SKILLS_DIR, file), 'utf8'), file);
    if (!parsed.ok) throw new Error(`${file}: ${parsed.error}`);
    const skill = parsed.value;
    return skill.schedule !== null && 'promptTemplate' in skill ? [{ file, skill }] : [];
  });

describe('the workspace skills', () => {
  it('finds the scheduled prompt skills it is meant to check', () => {
    const files = scheduledPromptSkills.map((s) => s.file);
    expect(files).toEqual(
      expect.arrayContaining(['learn-lesson.yaml', 'learn-recall.yaml', 'learn-feynman.yaml']),
    );
  });

  it.each(
    scheduledPromptSkills.flatMap(({ file, skill }) =>
      (['claude', 'pi'] as const).map((serviceBackend) => [file, serviceBackend, skill] as const),
    ),
  )('%s has another backend to rerun on under AGENT_BACKEND=%s', (_file, serviceBackend, skill) => {
    const primary = primaryTarget(skill, serviceBackend);
    expect((skill.fallback ?? []).map((target) => target.backend)).toContain(
      primary.backend === 'claude' ? 'pi' : 'claude',
    );
  });
});
