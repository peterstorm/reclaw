import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  type Amount,
  type Found,
  neededFor,
  recipeOfPage,
  searchTextOf,
  searchesFor,
} from './ingredients.js';
import { parseRecipeUrl } from './recipe-sites.js';

const URL =
  parseRecipeUrl('https://mummum.dk/lasagne/') ??
  (() => {
    throw new Error('no recipe');
  })();
const g = (count: number): Amount => ({ unit: 'g', count });
const pieces = (count: number): Amount => ({ unit: 'pieces', count });
type Hit = readonly [
  name: string,
  holds: Amount | null,
  fields?: { size?: string; kroner?: number; shelf?: string; available?: boolean; spice?: boolean },
];
const hit = ([
  name,
  holds,
  { size = '', kroner = 10, shelf = '', available = true, spice = false } = {},
]: Hit): Found => ({
  product: { id: name, name, size, hundredths: kroner * 100, available, organic: false, spice },
  holds,
  shelf,
});

/** What is bought for one line of a recipe for four, when the store finds these. */
const bought = (line: string, hits: readonly Hit[], portions = 4) => {
  const page = { title: 'Dish', people: 4, minutes: null, ingredients: [line] };
  const found = new Map(neededFor(page).map((needed) => [searchTextOf(needed), hits.map(hit)]));
  const [first] = recipeOfPage(URL, page, portions, found).ingredients;
  const [best] = first?.choices ?? [];
  return best === undefined ? null : `${best.packs} × ${best.product.name}`;
};

describe('a line of a recipe', () => {
  it.each([
    ['450 g svinemørbrad, i tern', 'mørbrad'],
    ['1 dåse hakkede tomater', 'hakkede tomater'],
    ['2 finthakkede løg', 'løg'],
    ['2 pressede fed hvidløg', 'hvidløg'],
    ['1½ dl piskefløde, madlavningsfløde eller mælk', 'piskefløde'],
    ['saften fra 1 lime', 'lime'],
    ['3 limeblade tørret eller frisk', 'limeblade'],
    ['600 g. oksekød i tern', 'oksekød i tern'],
    ['1 kg oksebov', 'oksekød i tern'],
    ['3 hele røde chilipebre', 'røde chili'],
  ])('%s is searched as %s', (line, text) => {
    expect(neededFor({ ingredients: [line] }).map(searchTextOf)).toEqual([text]);
  });

  it('can name several things, when it says no amount', () => {
    expect(
      neededFor({ ingredients: ['creme fraiche, majs og limebåde'] }).map(({ name }) => name),
    ).toEqual(['creme fraiche', 'majs', 'limebåde']);
  });

  it('is nothing to buy when it is a heading, salt, water or a spoon of spice', () => {
    const lines = [
      'Tilbehør:',
      'salt',
      '2 dl vand',
      '1 tsk paprika',
      '1 kanelstang',
      'oregano',
      'salt og friskkværnet hvid peber',
    ];
    expect(neededFor({ ingredients: lines }).filter(({ basic }) => !basic)).toEqual([]);
  });

  it('is no spice when it is fresh', () => {
    const lines = ['rød peberfrugt', 'peberrod', 'frisk koriander', 'rød chili', 'saltede mandler'];
    expect(neededFor({ ingredients: lines }).filter(({ basic }) => basic)).toEqual([]);
  });

  it('is searched when it is not at home, or when the user asks to buy it', () => {
    const page = { ingredients: ['2 løg', '1 tsk paprika', '3 løg', 'salt'] };
    expect(searchesFor(page, [])).toEqual(['løg']);
    expect(searchesFor(page, ['Paprika'])).toEqual(['løg', 'paprika']);
  });

  it('is meat when it only ends as wine does', () => {
    const lines = [
      '400 g hakket svin',
      '500 g hakket okse og svin',
      '1 kg vildsvin',
      '1 dl risvin',
    ];
    expect(neededFor({ ingredients: lines }).map(({ leave }) => leave)).toEqual([
      null,
      null,
      null,
      'your choice',
    ]);
  });

  it('is for the user to decide on when it is optional or wine', () => {
    const lines = ['evt. 1 håndfuld persille', '2 dl rødvin', '2 spsk eddike'];
    expect(neededFor({ ingredients: lines }).map(({ leave }) => leave)).toEqual([
      'optional',
      'your choice',
      null,
    ]);
  });

  it('counts together with another one of the same thing', () => {
    const [butter, ...others] = neededFor({ ingredients: ['25 g smør', '2 løg', '50 g smør'] });
    expect(butter?.measure).toEqual({ kind: 'amount', amount: { unit: 'g', count: 75 } });
    expect(others).toHaveLength(1);
  });

  it.each([
    ['1 dåse majs', '2 dåser majs', { kind: 'packs', count: 3 }],
    ['smør', '50 g smør', { kind: 'amount', amount: { unit: 'g', count: 50 } }],
    ['50 g smør', 'smør', { kind: 'amount', amount: { unit: 'g', count: 50 } }],
    ['200 g majs', '1 dåse majs', { kind: 'packs', count: 1 }],
    ['1 dåse majs', '200 g majs', { kind: 'packs', count: 1 }],
    ['100 g løg', '2 løg', { kind: 'amount', amount: { unit: 'g', count: 300 } }],
    // What one weighs is not known.
    ['100 g jordskok', '2 jordskok', { kind: 'amount', amount: { unit: 'g', count: 100 } }],
  ])('%s and %s are together %j', (one, other, measure) => {
    const all = neededFor({ ingredients: [one, other] });
    expect(all.map((needed) => needed.measure)).toEqual([measure]);
  });
});

describe('the product for a line', () => {
  it.each<readonly [string, string | null, readonly Hit[]]>([
    [
      '500 g kyllingebryst',
      '1 × Kyllingebrystfilet',
      [
        ['Kyllingebryst', g(130), { shelf: 'Pålæg i Skiver' }],
        ['Kyllingebryst m. BBQ', g(550)],
        ['Kyllingebrystfilet', g(550), { kroner: 80 }],
      ],
    ],
    [
      '2 løg',
      '1 × Løg Zittauer',
      [
        ['Hvidløg', pieces(1)],
        ['Løg Zittauer', g(1000)],
      ],
    ],
    [
      '1 squash',
      '1 × Courgette / squash',
      [
        ['Squash Orange', { unit: 'ml', count: 2000 }, { shelf: 'Sodavand, appelsin', kroner: 5 }],
        ['Courgette / squash', pieces(1)],
      ],
    ],
    [
      '150 g røde linser',
      null,
      [
        ['Grønne linser', g(400)],
        ['Linser', g(400)],
      ],
    ],
    [
      '250 g champignon',
      '1 × Champignon',
      [
        ['Champignon', g(230), { size: '230 g / 115 g', kroner: 5 }],
        ['Champignon', g(250)],
      ],
    ],
    [
      '1 håndfuld frisk basilikum',
      '1 × Basilikum',
      [
        ['Basilikum tørret', g(25), { spice: true, kroner: 1 }],
        ['Basilikum', pieces(1)],
      ],
    ],
    // A bunch is not a jar, also when nobody says fresh. Fresh is not a jar, also by weight.
    ['1 bundt timian', null, [['Timian', g(15), { spice: true }]]],
    ['15 g frisk timian', null, [['Timian', g(15), { spice: true }]]],
    ['15 g timian', '1 × Timian', [['Timian', g(15), { spice: true }]]],
    [
      '1 svinemørbrad (ca. 400 g)',
      '1 × Mørbrad af gris',
      [
        ['Mørbradbøffer', g(300)],
        ['Mørbrad af gris', g(400)],
      ],
    ],
    [
      '150 g cheddar',
      '1 × Cheddar',
      [
        ['Cheddar-chili pølser', g(450), { kroner: 1 }],
        ['Cheddar', g(200)],
      ],
    ],
    // The cheaper one for the whole amount, wherever it stands.
    [
      '500 g hakket oksekød',
      '1 × Hakket oksekød 8-12%',
      [
        ['Hakket oksekød 3-6%', g(500), { kroner: 60 }],
        ['Hakket oksekød 8-12%', g(500), { kroner: 40 }],
      ],
    ],
    // Six small packs save 5 kr, and are more to carry than that is worth.
    [
      '600 g hakket oksekød',
      '1 × Hakket oksekød stor',
      [
        ['Hakket oksekød lille', g(100), { kroner: 10 }],
        ['Hakket oksekød stor', g(600), { kroner: 65 }],
      ],
    ],
    // More of the recipe's words come before a lower price.
    [
      '1 dåse hakkede tomater',
      '1 × Hakkede tomater',
      [
        ['Tomater', g(400), { kroner: 5 }],
        ['Hakkede tomater', g(400), { kroner: 12 }],
      ],
    ],
    ['2 løg', null, [['Løg', g(1000), { available: false }]]],
    ['400 g pasta', '1 × Penne', [['Penne', g(500)]]],
  ])('%s: %s', (line, product, hits) => {
    const best = bought(line, hits);
    // A product that is sold out stays a choice for nobody.
    expect(best).toBe(product);
  });

  it.each([
    ['800 g hakkede tomater', 4, '2 × Hakkede tomater'],
    ['800 g hakkede tomater', 8, '4 × Hakkede tomater'],
    ['440 g hakkede tomater', 4, '1 × Hakkede tomater'],
    ['2 dåser hakkede tomater', 8, '4 × Hakkede tomater'],
    ['9 kg hakkede tomater', 4, null],
    ['12 dåser hakkede tomater', 4, '12 × Hakkede tomater'],
    ['500 dåser hakkede tomater', 4, null],
    ['1/0 dåser hakkede tomater', 4, null],
  ])('%s for %i: %s', (line, portions, packs) => {
    expect(bought(line, [['Hakkede tomater', g(400)]], portions)).toBe(packs);
  });

  it.each([
    ['4 fed hvidløg', pieces(1), 1],
    ['3 dl ris', g(1000), 1],
    ['4 æg', pieces(6), 1],
    ['3 gulerødder', g(1000), 1],
    // Cubes for two litres, and a bottle of it ready to use.
    ['8 dl oksefond', g(112), 1],
    ['8 dl oksefond', { unit: 'ml', count: 400 } as const, 2],
  ])('%s is a pack of %j', (line, holds, count) => {
    const name = line.replace(/^[\d ]+(?:fed |dl )?/, '');
    expect(bought(line, [[name, holds]])).toBe(`${count} × ${name}`);
  });

  it('is enough, but no pack too many, and never fewer for more people', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 50, max: 2000 }),
        fc.integer({ min: 100, max: 1000 }),
        fc.integer({ min: 1, max: 10 }),
        (need, size, portions) => {
          const packs = (people: number) =>
            Number(
              bought(`${need} g hakket oksekød`, [['Hakket oksekød', g(size)]], people)?.split(
                ' ',
              )[0] ?? Number.NaN,
            );
          const count = packs(portions);
          fc.pre(!Number.isNaN(count) && !Number.isNaN(packs(portions + 1)));
          const wanted = (need * portions) / 4;
          expect(count * size).toBeGreaterThanOrEqual(wanted - size * 0.11);
          expect((count - 1) * size).toBeLessThan(wanted);
          expect(packs(portions + 1)).toBeGreaterThanOrEqual(count);
        },
      ),
    );
  });

  it('is never anything for a line that cannot be read, and reading never fails', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary', maxLength: 60 }), (line) => {
        for (const { name } of neededFor({ ingredients: [line] })) expect(name.trim()).not.toBe('');
        expect(bought(line, [['Ø', g(1)]]) ?? '').toMatch(/^(?:\d+ × Ø)?$/);
      }),
    );
  });
});
