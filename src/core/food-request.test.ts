import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { offer } from './food-plan.js';
import {
  type FoodRequest,
  foodChoice,
  offersIn,
  parseChoice,
  parseFoodCommand,
} from './food-request.js';
import type { Recipe } from './meals.js';
import { RECIPE_PAGE } from './nemlig-meals.js';
import { LOW } from './running-low.js';

const recipe = (
  id: string,
  url: string,
  portions: number,
  title = 'A dish: with 2 portions',
): Recipe => ({
  id,
  title,
  url,
  portions,
  minutes: 45,
  written: [],
  ingredients: [{ name: 'oksebov', basic: false, leave: null, choices: [] }],
});
const SETTINGS = { organicFirst: true, atHome: [] };
const SITE = 'https://mummum.dk/lasagne/';
const message = [
  '🍲 One dish for Saturday and Sunday',
  offer('1', recipe('stew-1', `${RECIPE_PAGE}stew-1`, 8), SETTINGS),
  offer('2', recipe(SITE, SITE, 8), SETTINGS, true),
  '',
  '🍔 Burgers on Friday',
  offer('B', recipe('sliders-2', `${RECIPE_PAGE}sliders-2`, 4), SETTINGS),
].join('\n');
const withLow = [
  message,
  '',
  '🧺 Probably running low, to add to the same order',
  '• 2 × Fizz 1.5 L: 36 kr, usually 28 kr (Test-Cola Zero, 1,50 l, no. 20)',
  '• 1 × Rye bread, sliced: 22 kr (Rugbrød, no. 21)',
].join('\n');
const COLA = { productId: '20', packs: 2, name: 'Fizz 1.5 L', atStore: 'Test-Cola Zero, 1,50 l' };
const BREAD = { productId: '21', packs: 1, name: 'Rye bread, sliced', atStore: 'Rugbrød' };
const STEW = { id: 'stew-1', portions: 8 };
const LASAGNE = { id: SITE, portions: 8 };
const SLIDERS = { id: 'sliders-2', portions: 4 };

describe('the offers of a message', () => {
  it('are the dishes that were written into it', () => {
    expect([...offersIn(message).dishes]).toEqual([
      ['1', STEW],
      ['2', LASAGNE],
      ['B', SLIDERS],
    ]);
  });

  it('are read back whatever the title and the portions are', () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[\p{L}\d .:()-]{1,40}$/u),
        fc.integer({ min: 1, max: 32 }),
        (title, portions) => {
          const text = `🍲 x\n${offer('1', recipe('stew-1', `${RECIPE_PAGE}stew-1`, portions, title), SETTINGS)}`;
          expect(offersIn(text).dishes.get('1')).toEqual({ id: 'stew-1', portions });
        },
      ),
    );
  });

  it('are none in another message, or with an address of another site', () => {
    expect(offersIn(withLow.slice(2))).toEqual({ dishes: new Map(), low: [] });
    expect(
      offersIn('🍲 x\n1. Dish: about 1 kr for 8 portions\n   https://example.test/a/').dishes.size,
    ).toBe(0);
  });
});

describe('a choice', () => {
  const choose = (text: string) => parseChoice(text, offersIn(message));
  const fill = (fields: Partial<Extract<FoodRequest, { kind: 'fill' }>>) => ({
    ok: true,
    value: {
      kind: 'fill',
      dishes: [],
      beside: [],
      withBurgers: false,
      buyAlso: [],
      leaveOut: [],
      notOrganic: false,
      ...fields,
    },
  });

  it.each([
    ['1', { dishes: [STEW] }],
    ['1 and B', { dishes: [STEW, SLIDERS], withBurgers: true }],
    ['2+b', { dishes: [LASAGNE, SLIDERS], withBurgers: true }],
    ['1 og burgers!', { dishes: [STEW, SLIDERS], withBurgers: true }],
    ['B', { dishes: [SLIDERS], withBurgers: true }],
    ['1, 1', { dishes: [STEW] }],
    ['1 without ris and løg', { dishes: [STEW], leaveOut: ['ris', 'løg'] }],
    ['1 uden ris med olie', { dishes: [STEW], leaveOut: ['ris'], buyAlso: ['olie'] }],
    ['2 not organic', { dishes: [LASAGNE], notOrganic: true }],
    [
      '1 og B ikke økologisk, uden ris',
      { dishes: [STEW, SLIDERS], withBurgers: true, notOrganic: true, leaveOut: ['ris'] },
    ],
  ])('%s is read', (text, fields) => {
    expect(choose(text)).toEqual(fill(fields));
  });

  it.each(['is 1 spicy?', 'thanks', '', '1 for 6 people', 'and', 'without ris', '12'])(
    '%j is for chat',
    (text) => {
      expect(choose(text)).toBeNull();
    },
  );

  it.each([
    ['1, B and low', { dishes: [STEW, SLIDERS], withBurgers: true, beside: [COLA, BREAD] }],
    ['low', { beside: [COLA, BREAD] }],
    ['Low.', { beside: [COLA, BREAD] }],
    ['1 with low', { dishes: [STEW], beside: [COLA, BREAD] }],
    ['1 and low without cola', { dishes: [STEW], beside: [COLA, BREAD], leaveOut: ['cola'] }],
    ['1 with cola', { dishes: [STEW], beside: [COLA], buyAlso: ['cola'] }],
    ['1 med rugbrød og ris', { dishes: [STEW], beside: [BREAD], buyAlso: ['rugbrød', 'ris'] }],
    ['1', { dishes: [STEW] }],
  ])('%s is read when something runs low', (text, fields) => {
    expect(parseChoice(text, offersIn(withLow))).toEqual(fill(fields));
  });

  it('can be of what runs low in a message without dishes', () => {
    const onlyLow = `🍲 x\n${withLow.slice(withLow.indexOf('🧺'))}`;
    expect(parseChoice('low', offersIn(onlyLow))).toEqual(fill({ beside: [COLA, BREAD] }));
  });

  it('of what runs low is told when nothing does', () => {
    expect(choose(`1 and ${LOW}`)).toEqual({
      ok: false,
      error: 'That message offers 1, 2, B, and no low.',
    });
    expect(choose('1 with low')).toEqual(choose('1 and low'));
    expect(parseChoice('2', offersIn(withLow.replace(/^2\..*$/m, '')))).toEqual({
      ok: false,
      error: 'That message offers 1, B, low, and no 2.',
    });
  });

  it('of what is not there is told', () => {
    expect(choose('3 and B')).toEqual({
      ok: false,
      error: 'That message offers 1, 2, B, and no 3.',
    });
  });

  it('is only one in a reply to a food message of the assistant', () => {
    const reply = {
      kind: 'text',
      messageId: 1,
      author: 'assistant',
      text: message,
      truncated: false,
    } as const;
    expect(foodChoice('1', reply)).toEqual(fill({ dishes: [STEW] }));
    expect(foodChoice('1', { ...reply, author: 'user' })).toBeNull();
    expect(foodChoice('1', undefined)).toBeNull();
    // It offers nothing, so a number is about something else.
    expect(foodChoice('1', { ...reply, text: 'Which of the two?' })).toBeNull();
  });
});

describe('the command', () => {
  it.each([
    ['/food', { kind: 'plan' }],
    ['/food basket', { kind: 'basket' }],
    [`/food ${SITE}`, { kind: 'price', id: SITE, portions: null }],
    [`/food ${RECIPE_PAGE}stew-1?x=1 6`, { kind: 'price', id: 'stew-1', portions: 6 }],
  ])('%s is read', (text, value) => {
    expect(parseFoodCommand(text)).toEqual({ ok: true, value });
  });

  it.each([
    '/food pizza',
    '/food https://example.test/a/',
    `/food ${SITE} many`,
    `/food ${SITE} 4 5`,
  ])('%s is explained', (text) => {
    expect(parseFoodCommand(text)).toEqual({ ok: false, error: expect.stringContaining('Usage:') });
  });
});
