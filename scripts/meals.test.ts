import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const hasBun = spawnSync('bun', ['--version']).status === 0;

/** An empty home: there is no login in it, so the command never reaches the store. */
let home = '';
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'meals-cli-'));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const meals = (...args: readonly string[]) => {
  const { status, stdout, stderr } = spawnSync('bun', ['scripts/meals.ts', ...args], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home },
  });
  return { status, stdout, stderr };
};
const refused = (reason: string) => ({
  status: 1,
  stdout: '',
  stderr: expect.stringContaining(reason),
});

// Each test starts Bun, which takes seconds on a loaded machine.
describe.skipIf(!hasBun)('meals command', { timeout: 30_000 }, () => {
  it.each([
    [[], 'usage: meals.ts'],
    [['order'], 'usage: meals.ts'],
    [['fill'], 'usage: meals.ts'],
    [['fill', '--recipe', 'stew-1'], 'usage: meals.ts'],
    [['search'], 'usage: meals.ts'],
    [['basket'], 'groceries.ts login nemlig'],
    [['plan'], 'no note personal/recipes/food-plan.md'],
    [['fill', '--recipe', 'stew-1:8'], 'no note personal/recipes/food-plan.md'],
  ])('refuses %j with the reason and prints nothing', (args, reason) => {
    expect(meals(...args)).toEqual(refused(reason));
  });

  it('needs the login to fill the basket', () => {
    const recipes = join(home, 'dev/notes/remotevault/personal/recipes');
    mkdirSync(recipes, { recursive: true });
    writeFileSync(join(recipes, 'food-plan.md'), '## People\n- 4\n');
    expect(meals('fill', '--recipe', 'stew-1:8')).toEqual(refused('groceries.ts login nemlig'));
  });
});
