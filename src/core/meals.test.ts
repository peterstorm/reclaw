import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  type Ingredient,
  type Packs,
  type Recipe,
  type StoreProduct,
  type Want,
  type Wishes,
  chosen,
  isCalled,
  listCost,
  missingFrom,
  parsePacks,
  parsePortions,
  shoppingList,
  wantedPacks,
} from './meals.js';

const product = (id: string, name: string, fields: Partial<StoreProduct> = {}): StoreProduct => ({
  id,
  name,
  size: '1 kg',
  hundredths: 1000,
  available: true,
  organic: false,
  spice: false,
  ...fields,
});
const packs = (of: StoreProduct, count = 1): Packs => ({ product: of, packs: count });
const ingredient = (name: string, ...choices: readonly Packs[]): Ingredient => ({
  name,
  choices,
  basic: false,
  leave: null,
});
const recipe = (...ingredients: readonly Ingredient[]): Recipe => ({
  id: 'stew-1',
  title: 'Stew',
  url: 'https://example.test/stew-1',
  portions: 8,
  minutes: 45,
  written: [],
  ingredients,
});
const wishes = (fields: Partial<Wishes> = {}): Wishes => ({
  organicFirst: false,
  atHome: [],
  buyAlso: [],
  leaveOut: [],
  ...fields,
});

const onions = product('1', 'Løg');
const organicOnions = product('2', 'Løg øko.', { organic: true, hundredths: 1800 });

describe('the product for an ingredient', () => {
  const all = ingredient('Løg', packs(onions), packs(organicOnions));

  it('is the choice of the store, or the organic one when that is wanted', () => {
    expect(chosen(all, false)?.product).toBe(onions);
    expect(chosen(all, true)?.product).toBe(organicOnions);
  });

  it('is the cheapest organic one for all the packs together', () => {
    const small = product('3', 'Løg øko. små', { organic: true, hundredths: 1000 });
    const list = ingredient('Løg', packs(onions), packs(small, 3), packs(organicOnions));
    expect(chosen(list, true)?.product).toBe(organicOnions);
  });

  it('is never another thing, organic or not', () => {
    const romaine = product('4', 'Romaine øko.', { organic: true });
    const radicchio = product('5', 'Radicchio');
    expect(chosen(ingredient('Salat', packs(radicchio), packs(romaine)), true)?.product).toBe(
      radicchio,
    );
    const soldOut = { ...radicchio, available: false };
    expect(chosen(ingredient('Salat', packs(soldOut), packs(romaine)), true)).toBeNull();
  });

  it('is an alternative of the same kind when the first is sold out', () => {
    const soldOut = { ...onions, available: false };
    expect(chosen(ingredient('Løg', packs(soldOut), packs(organicOnions)), false)?.product).toBe(
      organicOnions,
    );
  });

  it('is none when the store has none', () => {
    expect(chosen(ingredient('Tandstikkere'), true)).toBeNull();
  });
});

describe('the shopping list', () => {
  const cumin = ingredient('Spidskommen', packs(product('6', 'Spidskommen', { spice: true })));
  const oil = ingredient('Neutral solsikkeolie', packs(product('7', 'Solsikkeolie')));
  const stock = ingredient('Terning', packs(product('8', 'Oksebouillon øko.')));
  const peas = ingredient('Sukkerærter', packs(product('9', 'Sukkerærter')));
  const salt = { ...ingredient('Salt'), basic: true };
  const stew = recipe(ingredient('Løg', packs(onions, 2)), cumin, oil, stock, peas, salt);

  it('leaves out spices, basics and what the note has at home', () => {
    const list = shoppingList([stew], wishes({ atHome: ['olie', 'bouillon', 'sukker'] }));
    expect(list).toEqual({
      ok: true,
      value: {
        buy: [packs(onions, 2), packs(product('9', 'Sukkerærter'))],
        beside: [],
        atHome: ['Spidskommen', 'Neutral solsikkeolie', 'Terning', 'Salt'],
        leftOut: [],
        yours: [],
        unavailable: [],
      },
    });
    expect(list.ok && listCost(list.value)).toBe(3000);
  });

  it.each([
    ['ris', 'basmatiris', true],
    ['ris', 'hakket gris', false],
    ['æg', 'pålæg', false],
    ['mel', 'karamel', false],
    ['løg', 'rødløg', true],
    ['løg', 'hvidløg', false],
    ['hvidløg', 'hvidløg', true],
  ])('with %s at home, takes %s to be there: %s', (kind, name, there) => {
    const list = shoppingList(
      [recipe(ingredient(name, packs(product('1', name))))],
      wishes({ atHome: [kind] }),
    );
    expect(list.ok && list.value.atHome).toEqual(there ? [name] : []);
  });

  it('follows the wishes, whatever the case', () => {
    const list = shoppingList([stew], wishes({ buyAlso: ['spidskommen'], leaveOut: [' LØG '] }));
    expect(list.ok && list.value.buy.map((b) => b.product.id)).toEqual(['6', '7', '8', '9']);
    expect(list.ok && list.value.leftOut).toEqual(['Løg']);
  });

  it('refuses a wish that names nothing in the dishes', () => {
    expect(shoppingList([stew], wishes({ leaveOut: ['Fisk', 'Løg'] }))).toEqual({
      ok: false,
      error: { unknown: ['Fisk'] },
    });
  });

  it('has what is bought beside the dishes, unless a wish leaves it out', () => {
    const cola = {
      productId: '20',
      packs: 2,
      name: 'Fizz 1.5 L',
      atStore: 'Test-Cola Zero, 1,50 l',
    };
    const milk = { productId: '21', packs: 1, name: 'Milk', atStore: 'Mælk' };
    const list = (fields: Partial<Wishes>) => shoppingList([stew], wishes(fields), [cola, milk]);
    expect(list({ leaveOut: ['cola'] })).toMatchObject({
      value: { beside: [milk], leftOut: ['Fizz 1.5 L'] },
    });
    // It is no wish of a dish, and it is not unknown.
    expect(list({ buyAlso: ['milk'] })).toMatchObject({ value: { beside: [cola, milk] } });
    expect(list({ leaveOut: ['fisk'] })).toEqual({ ok: false, error: { unknown: ['fisk'] } });
    expect(list({ leaveOut: ['løg'] })).toMatchObject({ value: { beside: [cola, milk] } });
  });

  it.each([
    ['cola', true],
    ['Test cola', true],
    ['test-cola zero', true],
    ['1.5 l', true],
    ['fizz', true],
    ['col', false],
    ['zero fizz', false],
    ['...', false],
  ])('finds what is called %j by its words: %s', (name, called) => {
    const cola = {
      productId: '20',
      packs: 2,
      name: 'Fizz 1.5 L',
      atStore: 'Test-Cola Zero, 1,50 l',
    };
    expect(isCalled([name], cola)).toBe(called);
  });

  it('leaves to the user what is optional or a matter of taste, unless asked for it', () => {
    const wine = {
      ...ingredient('rødvin', packs(product('7', 'Rødvin'))),
      leave: 'your choice',
    } as const;
    const list = shoppingList([recipe(wine)], wishes());
    expect(list.ok && [list.value.buy, list.value.yours]).toEqual([[], ['rødvin (your choice)']]);
    const asked = shoppingList([recipe(wine)], wishes({ buyAlso: ['rødvin'] }));
    expect(asked.ok && [asked.value.buy.length, asked.value.yours]).toEqual([1, []]);
  });

  it('takes a wish for a whole word of an ingredient', () => {
    const rice = ingredient('basmati ris', packs(product('8', 'Basmati ris')));
    const garlic = ingredient('hvidløg', packs(product('9', 'Hvidløg')));
    const list = shoppingList([recipe(rice, garlic)], wishes({ leaveOut: ['ris'] }));
    expect(list.ok && list.value.leftOut).toEqual(['basmati ris']);
    expect(shoppingList([recipe(garlic)], wishes({ leaveOut: ['løg'] })).ok).toBe(false);
  });

  it('names what the store has none of', () => {
    const none = ingredient('Persille', packs(product('10', 'Persille', { available: false })));
    const list = shoppingList([recipe(none)], wishes());
    expect(list.ok && list.value).toMatchObject({ buy: [], unavailable: ['Persille'] });
  });

  it('has a product of two dishes once, with the packs of both', () => {
    const list = shoppingList([stew, recipe(ingredient('Løg', packs(onions)))], wishes());
    expect(list.ok && list.value.buy[0]).toEqual(packs(onions, 3));
  });
});

describe('filling a basket', () => {
  const want = fc.record({
    productId: fc.constantFrom('a', 'b', 'c', 'd'),
    packs: fc.integer({ min: 1, max: 9 }),
  });
  const wants = fc.array(want);
  const packsOf = (lines: readonly Want[], id: string) =>
    lines.filter((l) => l.productId === id).reduce((sum, l) => sum + l.packs, 0);

  /** The store sets a line to the number it is given. */
  const fill = (lines: readonly Want[], wanted: readonly Want[]) =>
    missingFrom({ lines: lines.map((l) => ({ ...l, name: '' })) }, wanted).reduce(
      (now, change) => [...now.filter((l) => l.productId !== change.productId), change],
      lines,
    );

  it('gives at least what is wanted, takes nothing away, and has nothing to do the second time', () => {
    fc.assert(
      fc.property(wants, wants, (own, asked) => {
        const start = wantedPacks({ buy: [], beside: [] }, own);
        const wanted = wantedPacks({ buy: [], beside: [] }, asked);
        const filled = fill(start, wanted);
        for (const id of ['a', 'b', 'c', 'd']) {
          expect(packsOf(filled, id)).toBeGreaterThanOrEqual(packsOf(wanted, id));
          expect(packsOf(filled, id)).toBeGreaterThanOrEqual(packsOf(start, id));
        }
        expect(fill(filled, wanted)).toEqual(filled);
      }),
    );
  });

  it('counts a product of a dish that is also asked for by itself', () => {
    const more = { productId: '1', packs: 1, name: 'Onions', atStore: 'Løg' };
    const list = { buy: [packs(onions, 2)], beside: [more] };
    expect(wantedPacks(list, [{ productId: '1', packs: 1 }])).toEqual([
      { productId: '1', packs: 4 },
    ]);
  });
});

const LASAGNE = 'https://mummum.dk/lasagne/';
it.each([
  ['chili-con-carne-98003626:8', { id: 'chili-con-carne-98003626', portions: 8 }],
  [`${LASAGNE}:8`, { id: LASAGNE, portions: 8 }],
  ['https://example.test/lasagne/:8', null],
  ['stew-1', null],
  ['stew-1:0', null],
  ['stew-1:100', null],
  ['../basket:1', null],
])('reads %s as portions of a dish', (text, expected) => {
  expect(parsePortions(text)).toEqual(expected);
});

it.each([
  ['100160:12', { productId: '100160', packs: 12 }],
  [`${LASAGNE}:2`, null],
  ['stew-1:2', null],
  ['100160', null],
])('reads %s as packs of a product', (text, expected) => {
  expect(parsePacks(text)).toEqual(expected);
});
