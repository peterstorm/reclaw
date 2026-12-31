import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  type FoodPlan,
  type Shelf,
  bestSlot,
  foodPlanMessage,
  fridayFrom,
  isCalledBurger,
  isForUs,
  isOfBeef,
  rotation,
} from './food-plan.js';
import { addDays } from './household-supply.js';
import { isoDateSchema } from './iso-date.js';
import type { DeliverySlot, Dish, Recipe } from './meals.js';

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
  ingredients: [
    {
      name: 'Hakket oksekød',
      basic: false,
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

it('leaves out a dish by a word in its name or its ingredients', () => {
  expect(isForUs(recipe(), { notForUs: ['svampe'] })).toBe(true);
  expect(isForUs(recipe(), { notForUs: ['okse'] })).toBe(false);
  expect(isForUs(recipe({ title: 'Lever' }), { notForUs: ['lever'] })).toBe(false);
});

it('knows a beef burger from the rest of its shelf', () => {
  const called = (title: string) => isCalledBurger({ ...dish('x'), title });
  expect(['Smashburger', 'Hjemmelavede sliders'].every(called)).toBe(true);
  expect(['Banh mi sandwich', 'Edderkoppeburger'].some(called)).toBe(false);
  expect(isOfBeef(recipe())).toBe(true);
  expect(isOfBeef({ ingredients: [{ name: 'Halloumi', basic: false, choices: [] }] })).toBe(false);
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

  it('is the cheapest that fits, and of equal ones the shortest wait', () => {
    const cheap = slot({ hundredths: 500 });
    const short = slot({ hundredths: 500, to: 14 });
    expect(bestSlot([slot(), cheap, short], FRIDAY, hours, now)).toBe(short);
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
    dishes: [recipe()],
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

Reply with a number, and B if you want the burgers. I fill the basket and send the link; you choose the time and pay. Spices and what your note has at home are not in the prices.`);
  });

  it('says so when no dish fits and no time is left', () => {
    const text = foodPlanMessage({ ...plan, dishes: [], burgers: null, slots: [] });
    expect(text).toContain('None of the dishes fits what your note leaves out.');
    expect(text).toContain('nemlig.com has no time left that fits.');
    expect(text).not.toContain('🍔');
  });
});
