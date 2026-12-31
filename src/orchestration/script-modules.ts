// ─── The scripts of this process ──────────────────────────────────────────────
//
// A process keeps the modules it has loaded, whatever happens to their files. A script that is first loaded
// after an update is new code on old modules: at best it fails on a missing export. So every script is loaded
// at the start, and one that comes later waits for a restart (ADR 0032).

import { errorMessage } from '../core/error-message.js';
import { type ScriptModule, scriptPathOf, splitByLoadedScripts } from '../core/script-skill.js';
import type { SkillRegistry } from '../core/types.js';
import type { ScriptSkillDeps } from './script-skill.js';

type ImportModule = ScriptSkillDeps['importModule'];

export type ScriptModules = {
  /**
   * Takes a registry and says which of its skills can run. The first one is that of the start: its scripts
   * are loaded, and no others ever are.
   */
  readonly admit: (registry: SkillRegistry) => ReturnType<typeof splitByLoadedScripts>;
  /** A script loaded at the start. Rejects for any other, and with the reason when loading failed. */
  readonly importModule: ImportModule;
};

export const createScriptModules = (
  skillsDir: string,
  importModule: ImportModule,
): ScriptModules => {
  let loaded: ReadonlyMap<string, Promise<ScriptModule>> | null = null;

  const load = (path: string): Promise<ScriptModule> => {
    const module = importModule(path);
    // Said now, not only when its job fails, which can be a week later.
    module.catch((error: unknown) => {
      console.error(`[scripts] ${path} cannot be loaded, its jobs will fail:`, errorMessage(error));
    });
    return module;
  };

  return {
    admit: (registry) => {
      loaded ??= new Map(
        [...registry.values()].flatMap((skill) => {
          if (!('script' in skill)) return [];
          const path = scriptPathOf(skillsDir, skill);
          return [[path, load(path)] as const];
        }),
      );
      return splitByLoadedScripts(registry, skillsDir, loaded);
    },
    importModule: async (path) => {
      if (loaded === null) throw new Error('no script is loaded yet');
      const module = loaded.get(path);
      if (module === undefined)
        throw new Error('it came after reclaw started: restart reclaw first');
      return module;
    },
  };
};
