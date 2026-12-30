import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  CATEGORY_TITLES,
  type CategoryRules,
  categorise,
  describeNoteError,
  parseCategoryNote,
} from './spending-categories.js';

const rulesOf = (note: string): CategoryRules => {
  const rules = parseCategoryNote(note);
  if (!rules.ok) throw new Error(describeNoteError(rules.error));
  return rules.value;
};

describe('the category note', () => {
  it('is read from its headings and lists, whatever stands before the first category', () => {
    const rules = rulesOf(
      [
        '---',
        'title: Categories',
        '---',
        '# Categories',
        '- not a payee',
        '',
        '## Groceries in shops',
        '- Corner Shop',
        '* Village Store  ',
        '## takeaway and cafes',
        '- Noodle Bar',
      ].join('\r\n'),
    );
    expect(categorise('CORNER SHOP', rules)).toBe('groceries');
    expect(categorise('Village Store', rules)).toBe('groceries');
    expect(categorise('noodle bar', rules)).toBe('eating-out');
    expect(categorise('not a payee', rules)).toBeNull();
  });

  it('names every line that does not fit, so no payee is left out unseen', () => {
    const note = [
      '## Groceries in shops',
      '- Corner Shop',
      'Village Store',
      '- !!',
      '## Sweets',
      '- Ignored, its category is already reported',
      '## Transport',
      '- corner shop',
      '- Bus',
      '- Bus',
    ].join('\n');
    const rules = parseCategoryNote(note);
    expect(rules.ok ? 'no error' : describeNoteError(rules.error)).toBe(
      'personal/finance/spending-categories.md: line 3: expected "- payee"; ' +
        'line 4: expected "- payee"; line 5: "Sweets" is not a category; ' +
        'line 8: this payee is also under "Groceries in shops"',
    );
  });

  it('accepts every category title', () => {
    for (const [category, title] of Object.entries(CATEGORY_TITLES)) {
      expect(categorise('Some Payee', rulesOf(`## ${title}\n- Some Payee`))).toBe(category);
    }
  });
});

describe('categorise', () => {
  const rules = rulesOf(
    [
      '## Groceries in shops',
      '- Købmand',
      '- Art',
      '## Health',
      '- Købmand Pharmacy',
      '## Home and garden',
      '- Garden & Co.',
    ].join('\n'),
  );

  it.each([
    ['KOEBMAND NORTH', 'groceries'],
    ['købmand.example', 'groceries'],
    ['Købmand Pharmacy South', 'health'],
    ['The Garden Co', 'home'],
    ['MobilePay Art', 'groceries'],
    // Whole words only: `Art` is not in these.
    ['Bart', null],
    ['Artist', null],
    ['', null],
  ])('puts %j under %j', (payee, category) => {
    expect(categorise(payee, rules)).toBe(category);
  });

  it('gives the same answer for any order of the note and any case of the payee', () => {
    const payee = fc.constantFrom('Købmand', 'Købmand Pharmacy', 'Art', 'Garden & Co.', 'Other');
    const lines = [
      ['Groceries in shops', 'Købmand'],
      ['Health', 'Købmand Pharmacy'],
      ['Groceries in shops', 'Art'],
      ['Home and garden', 'Garden & Co.'],
    ];
    fc.assert(
      fc.property(
        fc.shuffledSubarray(lines, { minLength: lines.length }),
        payee,
        fc.constantFrom('', ' North', ' 12'),
        (order, name, suffix) => {
          const shuffled = rulesOf(order.map(([title, p]) => `## ${title}\n- ${p}`).join('\n'));
          const expected = categorise(name, rules);
          expect(categorise(`${name}${suffix}`, shuffled)).toBe(expected);
          expect(categorise(name.toUpperCase(), shuffled)).toBe(expected);
        },
      ),
    );
  });
});
