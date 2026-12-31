import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  type FoodPlan,
  type Shelf,
  bestSlot,
  foodPlanMessage,
  fridayFrom,
  isCalledBurger,
  isOfBeef,
  isSold,
  notForUsIn,
  rotation,
} from './food-plan.js';
import { addDays } from './household-supply.js';
import { isoDateSchema } from './iso-date.js';
import type { DeliverySlot, Dish, Recipe } from './meals.js';
import { MAX_REPLY_CONTEXT_CHARS } from './types.js';

const day = (text: string) => isoDateSchema.parse(text);
const FRIDAY = day('2027-01-01');
const dish = (id: string, popular = false): Dish => ({ id, title: id, popular });

it.each([
  ['2026-12-31', '2027-01-01'],
  ['2027-01-01', '2027-01-01'],
  ['2027-01-02', '2027-01-08'],
])('plans from %s for Friday %s', (from, friday) => {
  expect(fridayFrom(day(from))).toBe(friday);
});

describe('the rotation', () => {
  const shelf = fc.record({
    name: fc.constantFrom('stews', 'soups', 'bakes'),
    dishes: fc.array(
      fc
        .record({ id: fc.stringMatching(/^[a-f]{1,2}$/), popular: fc.boolean() })
        .map(({ id, popular }) => dish(id, popular)),
    ),
  });

  it('has every dish once, in the same order each time', () => {
    fc.assert(
      fc.property(fc.array(shelf, { maxLength: 4 }), (shelves) => {
        const ids = rotation(shelves, [], FRIDAY).map(({ id }) => id);
        expect(new Set(ids).size).toBe(ids.length);
        expect(new Set(ids)).toEqual(new Set(shelves.flatMap((s) => s.dishes.map((d) => d.id))));
        expect(rotation(shelves, [], FRIDAY).map(({ id }) => id)).toEqual(ids);
      }),
    );
  });

  const shelves: readonly Shelf[] = [
    { name: 'stews', dishes: [dish('stew-1'), dish('stew-2', true), dish('stew-3')] },
    { name: 'soups', dishes: [dish('soup-1'), dish('soup-2', true)] },
  ];
  const ids = (past: Parameters<typeof rotation>[1], friday = FRIDAY) =>
    rotation(shelves, past, friday).map(({ id }) => id);

  it('begins with the popular dish of each shelf', () => {
    expect(new Set(ids([]).slice(0, 2))).toEqual(new Set(['stew-2', 'soup-2']));
  });

  it('is another one in other weeks', () => {
    const weeks = Array.from({ length: 8 }, (_, i) => ids([], addDays(FRIDAY, 7 * i)).join());
    expect(new Set(weeks).size).toBeGreaterThan(1);
  });

  it.each([
    ['suggested', 13, true],
    ['suggested', 14, false],
    ['bought', 41, true],
    ['bought', 42, false],
  ] as const)('puts a dish %s %i days ago last: %s', (kind, ago, last) => {
    const order = ids([{ id: 'stew-2', day: addDays(FRIDAY, -ago), kind }]);
    expect(order.at(-1) === 'stew-2').toBe(last);
    expect(order).toHaveLength(5);
  });
});

const recipe = (fields: Partial<Recipe> = {}): Recipe => ({
  id: 'stew-1',
  title: 'Gryderet',
  url: 'https://example.test/stew-1',
  portions: 8,
  minutes: 45,
  written: [],
  ingredients: [
    {
      name: 'Hakket oksekød',
      basic: false,
      leave: null,
      choices: [
        { packs: 2, product: { ...product('1', 'Oksekød'), hundredths: 5000 } },
        { packs: 2, product: { ...product('2', 'Oksekød øko.'), hundredths: 9000, organic: true } },
      ],
    },
  ],
  ...fields,
});
function product(id: string, name: string) {
  return { id, name, size: '500 g', hundredths: 0, available: true, organic: false, spice: false };
}

it.each([
  ['svampe', {}, false],
  ['okse', {}, true],
  ['lever', { title: 'Lever' }, true],
  // What is written behind the name of the ingredient can be what somebody cannot eat.
  ['pinjekerner', { written: ['100 g pesto (med Pinjekerner)'] }, true],
])('finds what is not for us by a word: %s in %j', (word, fields, found) => {
  expect(notForUsIn(recipe(fields), { notForUs: ['fisk', word] })).toEqual(found ? [word] : []);
});

it('does not suggest a dish of which the store lacks more than two things', () => {
  const lacking = (count: number) =>
    recipe({
      ingredients: Array.from({ length: count }, (_, i) => ({
        name: `thing ${i}`,
        basic: false,
        leave: null,
        choices: [],
      })),
    });
  const settings = { organicFirst: false, atHome: [] };
  expect(isSold(lacking(2), settings)).toBe(true);
  expect(isSold(lacking(3), settings)).toBe(false);
});

it('knows a beef burger from the rest of its shelf', () => {
  const called = (title: string) => isCalledBurger({ ...dish('x'), title });
  expect(['Smashburger', 'Hjemmelavede sliders'].every(called)).toBe(true);
  expect(['Banh mi sandwich', 'Edderkoppeburger'].some(called)).toBe(false);
  expect(isOfBeef(recipe())).toBe(true);
  expect(
    isOfBeef({ ingredients: [{ name: 'Halloumi', basic: false, leave: null, choices: [] }] }),
  ).toBe(false);
});

const slot = (fields: Partial<DeliverySlot> = {}): DeliverySlot => ({
  day: FRIDAY,
  from: 12,
  to: 17,
  hundredths: 1100,
  orderBefore: '2027-01-01T00:00',
  ...fields,
});

describe('the delivery time', () => {
  const hours = { from: 12, to: 18 };
  const now = '2026-12-31T09:00';

  it('is the cheapest that fits, and of equally cheap ones the narrowest, then the earliest', () => {
    const cheap = slot({ hundredths: 500 });
    const short = slot({ hundredths: 500, to: 14 });
    const later = slot({ hundredths: 500, from: 14, to: 16 });
    expect(bestSlot([slot(), cheap, later, short], FRIDAY, hours, now)).toBe(short);
  });

  it.each([
    ['too early', { from: 11 }],
    ['too late to cook', { to: 19 }],
    ['on another day', { day: day('2027-01-02') }],
    ['no longer to be ordered', { orderBefore: now }],
  ])('is none that is %s', (_, fields) => {
    expect(bestSlot([slot(fields)], FRIDAY, hours, now)).toBeNull();
  });
});

describe('the message', () => {
  const plan: FoodPlan = {
    friday: FRIDAY,
    now: '2026-12-31T09:00',
    settings: { people: 4, notForUs: [], atHome: [], organicFirst: true },
    burgers: recipe({ title: 'Smashburger ', portions: 4, minutes: null }),
    dishes: [{ recipe: recipe(), bookmarked: false }],
    unread: [],
    low: {
      kind: 'read',
      items: [],
      unavailable: [],
      unknown: [],
      inBasket: [],
      unnumbered: [],
      later: [],
    },
    slots: [
      slot(),
      slot({ day: day('2027-01-02'), to: 16, hundredths: 0, orderBefore: '2027-01-01T16:00' }),
    ],
    minimum: 50_000,
  };

  it('has the dishes with prices and links, and a time for each plan', () => {
    expect(foodPlanMessage(plan)).toBe(`🍲 One dish for Saturday and Sunday
1. Gryderet: 45 min, about 180 kr for 8 portions, 100 kr not organic
   https://example.test/stew-1

🍔 Burgers on Friday, if you make them yourselves
B. Smashburger: about 180 kr for 4 portions, 100 kr not organic
   https://example.test/stew-1

🚚 Delivery
• With burgers: Friday 12-17, 11 kr, order by Thursday at midnight
• Without: Saturday 12-16, 0 kr, order by Friday at 16:00
• nemlig.com delivers from 500 kr of products.
• With B: 1 comes to 360 kr.

Reply with a number, and B if you want the burgers: "1 and B", "2 without ris" or "3 not organic". I fill the basket and send the link; you choose the time and pay. Spices and what your note has at home are not in the prices.`);
  });

  it('tells a bookmark, a long time, what the store does not sell and what could not be read', () => {
    const missing = { name: 'Oksebov', basic: false, leave: null, choices: [] };
    const long = recipe({ minutes: 210, ingredients: [...recipe().ingredients, missing] });
    const text = foodPlanMessage({
      ...plan,
      dishes: [{ recipe: long, bookmarked: true }],
      unread: ['Arla', 'your bookmarks'],
    });
    expect(text).toContain('1. Gryderet (your bookmark): 3.5 hours, about 180 kr');
    expect(text).toContain('stew-1\n   Not at nemlig.com: Oksebov\n');
    expect(text).toContain('Could not be read this time: Arla, your bookmarks.');
  });

  it('has what runs low, and what each dish makes of the order with it', () => {
    const product = {
      id: '7',
      name: 'Test cola',
      size: '1 l',
      hundredths: 1000,
      available: true,
      organic: false,
      spice: false,
    };
    const supply = {
      product: { name: 'Cola', priceIds: [], boughtAs: [] },
      times: 3,
      lastBought: FRIDAY,
      usuallyPaid: 1000,
      habit: null,
    };
    const low = { ...plan.low, items: [{ need: { supply, pieces: 2 }, product }] };
    const two = [recipe(), recipe({ ingredients: [] })].map((r) => ({
      recipe: r,
      bookmarked: false,
    }));
    const text = foodPlanMessage({ ...plan, low, dishes: two });
    expect(text).toContain('\n\n🧺 Probably running low, to add to the same order\n• 2 × Cola');
    expect(text).toContain('• With B and low: 1 comes to 380 kr, 2 comes to 200 kr.');
    expect(text).toContain('"1, B and low"');
    const without = foodPlanMessage({ ...plan, low, burgers: null });
    expect(without).toContain('• With low: 1 comes to 200 kr.');
    expect(foodPlanMessage({ ...plan, burgers: null })).not.toContain('comes to');
    expect(foodPlanMessage(plan)).not.toContain('low"');
    expect(foodPlanMessage({ ...plan, low, dishes: [] })).not.toContain('• With B and');
  });

  it('is one message, which a reply can be read against, however much runs low', () => {
    const long = (at: number) => `A followed product with a long name, no. ${at}`;
    const need = (at: number) => ({
      pieces: 12,
      supply: {
        product: { name: long(at), priceIds: [], boughtAs: [] },
        times: 3,
        lastBought: FRIDAY,
        usuallyPaid: 9900,
        habit: null,
      },
    });
    const names = Array.from({ length: 30 }, (_, at) => long(at));
    const items = names.slice(0, 10).map((name, at) => ({
      need: need(at),
      product: {
        id: '5000000',
        name,
        size: '1,50 l',
        hundredths: 9000,
        available: true,
        organic: false,
        spice: false,
      },
    }));
    const text = foodPlanMessage({
      ...plan,
      dishes: Array.from({ length: 3 }, () => ({ recipe: recipe(), bookmarked: true })),
      low: {
        kind: 'read',
        items,
        unavailable: names,
        unknown: [],
        inBasket: [],
        later: names,
        unnumbered: names,
      },
    });
    expect(text.length).toBeLessThan(MAX_REPLY_CONTEXT_CHARS);
    expect(text).toContain('no. 5 and 24 more');
  });

  it('says so when no dish fits and no time is left', () => {
    const text = foodPlanMessage({ ...plan, dishes: [], burgers: null, slots: [] });
    expect(text).toContain('None of the dishes fits what your note leaves out.');
    expect(text).toContain('nemlig.com has no time left that fits.');
    expect(text).not.toContain('🍔');
  });
});
