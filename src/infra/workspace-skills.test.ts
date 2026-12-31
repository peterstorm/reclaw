import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { primaryTarget } from '../core/backend-fallback.js';
import { parseSkillConfig } from '../core/skill-config.js';
import { AGENT_BACKEND_NAMES } from '../core/types.js';

// The real skill files, parsed as the runtime parses them. A scheduled skill with no fallback on
// another backend fails its whole job when the one it runs on is down: on 2026-11-26 the learn
// skills had none while Pi's desktop was off, and after AGENT_BACKEND went back to claude every
// `fallback: claude` was inert.

const SKILLS_DIR = join(import.meta.dirname, '../../workspace/skills');

const promptSkills = readdirSync(SKILLS_DIR)
  .filter((file) => file.endsWith('.yaml'))
  .flatMap((file) => {
    const parsed = parseSkillConfig(readFileSync(join(SKILLS_DIR, file), 'utf8'), file);
    if (!parsed.ok) throw new Error(`${file}: ${parsed.error}`);
    const skill = parsed.value;
    return 'promptTemplate' in skill ? [{ file, skill, prompt: skill.promptTemplate }] : [];
  });

const scheduledPromptSkills = promptSkills.filter(
  ({ skill }) => skill.schedule !== null || skill.dependsOn !== null,
);

/** Skills that reach the network but not the open web, or that need the host to do their job. */
const HOST_SKILLS: ReadonlySet<string> = new Set([
  'credential-health.yaml', // probes the host's own logins
  'homelab-watchdog.yaml', // checks and repairs the host's services
  'roadmap-mapping.yaml', // says "do not use the web"
]);
const READS_THE_WEB = /WebSearch|WebFetch|the web\b|web search|fetch-feeds|curl /i;

describe('the workspace skills', () => {
  it('reads the open web only in the sandbox', () => {
    const outside = scheduledPromptSkills
      .filter(
        ({ file, skill, prompt }) =>
          !HOST_SKILLS.has(file) &&
          skill.permissionProfile !== 'web-reader' &&
          READS_THE_WEB.test(prompt),
      )
      .map(({ file }) => file);
    expect(outside).toEqual([]);
  });

  it('gives the host to the skills that check it, and to no other', () => {
    const onHost = promptSkills
      .filter(({ skill }) => 'hostAccess' in skill)
      .map(({ file }) => file);
    expect(onHost).toEqual(['homelab-watchdog.yaml', 'skill-quality-monitor.yaml']);
  });

  it('gives hostInputs only to the skills that need host-collected data', () => {
    const declared = promptSkills.flatMap(({ file, skill }) =>
      'hostInputs' in skill && skill.hostInputs !== undefined && skill.hostInputs.length > 0
        ? [[file, skill.hostInputs] as const]
        : [],
    );
    expect(declared).toEqual([
      ['morning-briefing.yaml', ['merge-desk-list']],
      ['reclaw-evolve.yaml', ['evolve-digest']],
    ]);
  });

  it('lets no agent read what strangers wrote on dotslash.dev', () => {
    const readers = promptSkills
      .filter(({ prompt }) => /contacts\.jsonl|dotslash-contacts/.test(prompt))
      .map(({ file }) => file);
    expect(promptSkills.map(({ file }) => file)).toContain('morning-briefing.yaml');
    expect(readers).toEqual([]);
  });

  it('finds the scheduled prompt skills it is meant to check', () => {
    const files = scheduledPromptSkills.map((s) => s.file);
    expect(files).toEqual(
      expect.arrayContaining(['learn-lesson.yaml', 'learn-recall.yaml', 'learn-feynman.yaml']),
    );
  });

  it.each(
    scheduledPromptSkills.flatMap(({ file, skill }) =>
      AGENT_BACKEND_NAMES.map((serviceBackend) => [file, serviceBackend, skill] as const),
    ),
  )('%s has another backend to rerun on under AGENT_BACKEND=%s', (_file, serviceBackend, skill) => {
    const primary = primaryTarget(skill, serviceBackend);
    expect((skill.fallback ?? []).map((target) => target.backend)).toContain(
      primary.backend === 'claude' ? 'pi' : 'claude',
    );
  });
});
