import fc from 'fast-check';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScriptModule } from '../core/script-skill.js';
import { parseSkillConfig } from '../core/skill-config.js';
import { type SkillConfig, skillRegistryFromList } from '../core/types.js';
import { createScriptModules } from './script-modules.js';

const skillOf = (id: string, body: string): SkillConfig => {
  const parsed = parseSkillConfig(
    `name: ${id}\nschedule: "0 9 * * 4"\npermissionProfile: scheduled\n${body}`,
    `${id}.yaml`,
  );
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
};
const script = (id: string, file = `${id}.ts`) => skillOf(id, `script: ${file}`);
const prompt = (id: string) => skillOf(id, 'promptTemplate: hello');
const registryOf = (...skills: readonly SkillConfig[]) => skillRegistryFromList(skills);

const moduleOf = (text: string): ScriptModule => ({ run: async () => ({ kind: 'message', text }) });

describe('the scripts of this process', () => {
  const logged = vi.spyOn(console, 'error');
  beforeEach(() => {
    logged.mockReset().mockImplementation(() => {});
  });

  const modules = (importModule = vi.fn(async (path: string) => moduleOf(path))) => ({
    importModule,
    scripts: createScriptModules('/skills', importModule),
  });

  it('are loaded at the start, before any job asks for them', async () => {
    const { scripts, importModule } = modules();
    const { runnable, waiting } = scripts.admit(registryOf(script('bank'), prompt('briefing')));

    expect(importModule.mock.calls).toEqual([['/skills/bank.ts']]);
    expect([...runnable.keys()]).toEqual(['bank', 'briefing']);
    expect(waiting).toEqual([]);
    const { run } = await scripts.importModule('/skills/bank.ts');
    expect(await run({} as never)).toEqual({ kind: 'message', text: '/skills/bank.ts' });
    expect(importModule).toHaveBeenCalledOnce();
  });

  it('do not include one that came later: it waits, and is never imported', async () => {
    const { scripts, importModule } = modules();
    scripts.admit(registryOf(script('bank')));
    const later = registryOf(script('bank'), script('food-plan'), prompt('new-prompt'));

    for (const { runnable, waiting } of [scripts.admit(later), scripts.admit(later)]) {
      expect([...runnable.keys()]).toEqual(['bank', 'new-prompt']);
      expect(waiting).toEqual(['food-plan']);
    }
    await expect(scripts.importModule('/skills/food-plan.ts')).rejects.toThrow('restart reclaw');
    expect(importModule).toHaveBeenCalledOnce();
  });

  it('hold back what runs after one that waits, however far', () => {
    const runsAfter = (id: string, trigger: string): SkillConfig => {
      const parsed = parseSkillConfig(
        `name: x\npermissionProfile: scheduled\ndependsOn: ${trigger}\npromptTemplate: x`,
        `${id}.yaml`,
      );
      if (!parsed.ok) throw new Error(parsed.error);
      return parsed.value;
    };
    const { scripts } = modules();
    scripts.admit(registryOf(script('bank')));
    const { runnable, waiting } = scripts.admit(
      registryOf(
        runsAfter('last', 'middle'),
        runsAfter('middle', 'new'),
        script('new'),
        runsAfter('after-bank', 'bank'),
        script('bank'),
        runsAfter('round', 'and-round'),
        runsAfter('and-round', 'round'),
        runsAfter('alone', 'nobody'),
      ),
    );
    expect(waiting).toEqual(['last', 'middle', 'new']);
    expect([...runnable.keys()]).toEqual(['after-bank', 'bank', 'round', 'and-round', 'alone']);
  });

  it('are known by their file: a skill that is given another script waits', () => {
    const { scripts } = modules();
    scripts.admit(registryOf(script('bank')));
    expect(scripts.admit(registryOf(script('bank', 'bank-2.ts'))).waiting).toEqual(['bank']);
  });

  it('say at once when one cannot be loaded, and its job fails with the reason', async () => {
    const { scripts } = modules(vi.fn(() => Promise.reject(new Error('no such export'))));
    expect(scripts.admit(registryOf(script('bank'))).waiting).toEqual([]);

    await expect(scripts.importModule('/skills/bank.ts')).rejects.toThrow('no such export');
    expect(logged).toHaveBeenCalledWith(
      expect.stringContaining('/skills/bank.ts cannot be loaded'),
      'no such export',
    );
  });

  it('are none before the start', async () => {
    await expect(modules().scripts.importModule('/skills/bank.ts')).rejects.toThrow(
      'no script is loaded yet',
    );
  });

  it('decide for every skill of every later registry: it runs or it waits', () => {
    const skills = fc
      .uniqueArray(fc.integer({ min: 0, max: 9 }), { maxLength: 10 })
      .map((ids) => ids.map((id) => (id % 3 === 0 ? prompt(`s${id}`) : script(`s${id}`))));
    fc.assert(
      fc.property(skills, skills, (atStart, later) => {
        const { scripts, importModule } = modules();
        scripts.admit(registryOf(...atStart));
        const { runnable, waiting } = scripts.admit(registryOf(...later));

        expect([...runnable.keys(), ...waiting].sort()).toEqual(later.map(({ id }) => id).sort());
        for (const skill of runnable.values()) {
          if ('script' in skill) {
            expect(importModule).toHaveBeenCalledWith(`/skills/${skill.script}`);
          }
        }
        for (const id of waiting) {
          expect(importModule).not.toHaveBeenCalledWith(`/skills/${id}.ts`);
        }
      }),
    );
  });
});
