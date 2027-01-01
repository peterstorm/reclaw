import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { primaryTarget } from '../core/backend-fallback.js';
import { GIT_ACTIVITY_PROFILES, gitActivityProfile } from '../core/git-activity.js';
import { parseSkillConfig } from '../core/skill-config.js';
import { AGENT_BACKEND_NAMES, type HostInputName } from '../core/types.js';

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

const webReaderPromptSkills = promptSkills.filter(
  ({ skill }) => skill.permissionProfile === 'web-reader',
);

/** Skills that reach the network but not the open web, or that need the host to do their job. */
const HOST_SKILLS: ReadonlySet<string> = new Set([
  'homelab-watchdog.yaml', // checks and repairs the host's services
  'roadmap-mapping.yaml', // says "do not use the web"
]);
const READS_THE_WEB = /WebSearch|WebFetch|the web\b|web search|fetch-feeds|curl /i;

/** Every host input name mapped to the prompt variable it interpolates as. */
const HOST_INPUT_VARIABLES = {
  'merge-desk-list': 'mergeDeskList',
  'evolve-digest': 'evolveDigestPath',
  'git-activity': 'gitActivity',
} as const satisfies Record<HostInputName, string>;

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

  const UNPINNED_WEB_READERS = [
    'curriculum-builder.yaml',
    'hardware-intel.yaml',
    'roadmap-relate.yaml',
    'self-improvement.yaml',
    'tech-digest.yaml',
    'workstation-procurement-watch.yaml',
  ];
  const PI_PINNED_WEB_READERS = ['discount-watch.yaml', 'espresso-price-watch.yaml'];

  it('gives every web-reader skill a fallback on another backend under every AGENT_BACKEND', () => {
    expect(webReaderPromptSkills.map(({ file }) => file)).toEqual(
      expect.arrayContaining([...UNPINNED_WEB_READERS, ...PI_PINNED_WEB_READERS]),
    );
    for (const { file, skill } of webReaderPromptSkills) {
      for (const serviceBackend of AGENT_BACKEND_NAMES) {
        const primary = primaryTarget(skill, serviceBackend);
        const fallback = skill.fallback ?? [];
        expect(fallback.length, file).toBeGreaterThan(0);
        expect(
          fallback.some((target) => target.backend !== primary.backend),
          `${file} under AGENT_BACKEND=${serviceBackend}`,
        ).toBe(true);
      }
    }
  });

  it('lets the six unpinned web-reader skills follow AGENT_BACKEND, including agy', () => {
    const unpinned = webReaderPromptSkills.filter(({ skill }) => skill.backend === undefined);
    expect(unpinned.map(({ file }) => file).sort()).toEqual([...UNPINNED_WEB_READERS].sort());
    for (const { file, skill } of unpinned) {
      for (const serviceBackend of AGENT_BACKEND_NAMES) {
        expect(primaryTarget(skill, serviceBackend).backend, file).toBe(serviceBackend);
      }
      expect(primaryTarget(skill, 'agy').backend, file).toBe('agy');
    }
  });

  it('keeps the two Pi-pinned web-reader skills on Pi', () => {
    const pinned = webReaderPromptSkills.filter(({ skill }) => skill.backend !== undefined);
    expect(pinned.map(({ file }) => file).sort()).toEqual([...PI_PINNED_WEB_READERS].sort());
    for (const { file, skill } of pinned) {
      for (const serviceBackend of AGENT_BACKEND_NAMES) {
        expect(primaryTarget(skill, serviceBackend).backend, file).toBe('pi');
      }
      expect(
        (skill.fallback ?? []).map((target) => target.backend),
        file,
      ).toEqual(['claude']);
    }
  });

  it('never asks a prompt skill without hostAccess to invoke gh or read SHARED_GIT_QUERIES', () => {
    const directGithub = promptSkills.filter(
      ({ prompt, skill }) =>
        !('hostAccess' in skill) &&
        /SHARED_GIT_QUERIES|\bgh\s+(?:api|auth|issue|pr|release|repo|run|search|workflow)\b/.test(
          prompt,
        ),
    );
    expect(directGithub.map(({ file }) => file)).toEqual([]);
  });

  it('declares exactly the host inputs whose variables a prompt uses, in both directions', () => {
    for (const { file, skill, prompt } of promptSkills) {
      const declared =
        'hostInputs' in skill && skill.hostInputs !== undefined ? skill.hostInputs : [];
      const declaredVariables = declared.map((input) => HOST_INPUT_VARIABLES[input]).sort();
      const usedVariables = Object.values(HOST_INPUT_VARIABLES)
        .filter((variable) => prompt.includes(`{{${variable}}}`))
        .sort();
      expect(usedVariables, file).toEqual(declaredVariables);
    }
  });

  it('has a git-activity profile for every skill that declares it, and those skills follow AGENT_BACKEND', () => {
    const gitSkills = promptSkills.filter(
      ({ skill }) => 'hostInputs' in skill && skill.hostInputs?.includes('git-activity') === true,
    );
    expect(gitSkills.map(({ file }) => file).sort()).toEqual([
      'evening-journal.yaml',
      'insights-engine.yaml',
      'monthly-review.yaml',
      'weekly-review.yaml',
    ]);
    for (const { file, skill } of gitSkills) {
      const skillId = file.replace(/\.yaml$/, '');
      expect(gitActivityProfile(skillId), file).toBeDefined();
      expect(
        GIT_ACTIVITY_PROFILES[skillId as keyof typeof GIT_ACTIVITY_PROFILES],
        file,
      ).toBeDefined();
      expect(skill.backend, file).toBeUndefined();
      expect('model' in skill, file).toBe(false);
      expect(primaryTarget(skill, 'agy').backend, file).toBe('agy');
    }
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
    expect(declared.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))).toEqual([
      ['evening-journal.yaml', ['git-activity']],
      ['insights-engine.yaml', ['git-activity']],
      ['monthly-review.yaml', ['git-activity']],
      ['morning-briefing.yaml', ['merge-desk-list']],
      ['reclaw-evolve.yaml', ['evolve-digest']],
      ['weekly-review.yaml', ['git-activity']],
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
