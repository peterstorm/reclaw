import { describe, expect, it } from 'vitest';
import { describeFoodPlanError, parseFoodPlanNote } from './food-plan-note.js';

const note = (...lines: readonly string[]) => ['# Food Plan', '- an example', ...lines].join('\n');

describe('the food plan note', () => {
  it('says for how many, what not, what is at home and what is preferred', () => {
    expect(
      parseFoodPlanNote(
        note(
          '## People',
          '- 4',
          '',
          '## Not for us',
          '- Svampe',
          '## At home',
          '- Olie',
          '## Preferences',
          '- organic first',
        ),
      ),
    ).toEqual({
      ok: true,
      value: { people: 4, notForUs: ['svampe'], atHome: ['olie'], organicFirst: true },
    });
  });

  it('needs only the people', () => {
    expect(parseFoodPlanNote(note('## People', '- 2'))).toEqual({
      ok: true,
      value: { people: 2, notForUs: [], atHome: [], organicFirst: false },
    });
    expect(parseFoodPlanNote(note('## People'))).toEqual({
      ok: false,
      error: { kind: 'no-people' },
    });
  });

  it('tells every line that does not fit, so that no allergy is skipped', () => {
    const read = parseFoodPlanNote(
      note(
        '## People',
        '- four',
        '- 4',
        '- 5',
        '## Not for us',
        'nuts',
        '-  ',
        '## Preferences',
        '- x',
        '## Fish',
      ),
    );
    expect(read.ok ? [] : read.error.kind === 'unreadable' && read.error.problems).toEqual([
      { line: 4, expected: 'one number from 1 to 16' },
      { line: 6, expected: 'one number from 1 to 16' },
      { line: 8, expected: 'a line that starts with "- "' },
      // An empty word would be in every dish.
      { line: 9, expected: 'a line that starts with "- "' },
      { line: 11, expected: '"- organic first"' },
      { line: 12, expected: 'one of People, Not for us, At home, Preferences' },
    ]);
  });

  it('is explained to the user', () => {
    const where = 'personal/recipes/food-plan.md';
    expect(describeFoodPlanError({ kind: 'missing' })).toBe(`the vault has no note ${where}`);
    expect(describeFoodPlanError({ kind: 'no-people' })).toContain('"## People" needs a line');
    expect(
      describeFoodPlanError({ kind: 'unreadable', problems: [{ line: 4, expected: 'a number' }] }),
    ).toBe(`${where}: line 4: expected a number`);
  });
});
