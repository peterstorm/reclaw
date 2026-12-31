import { describe, expect, it } from 'vitest';
import type { FoodPlanSettings } from '../core/food-plan-note.js';
import { BURGER_SHELF } from '../core/food-plan.js';
import type { StoreError } from '../core/groceries.js';
import { isoDateSchema } from '../core/iso-date.js';
import type { Ingredient, MealStore, Recipe, Want } from '../core/meals.js';
import { err, ok } from '../core/types.js';
import { openDishHistory } from '../infra/dish-history.js';
import { openGroceryLedger } from '../infra/grocery-ledger.js';
import {
  type FoodPlanPorts,
  type Order,
  allDishes,
  fillBasket,
  runFoodPlan,
  suggestFoodPlan,
} from './food-plan.js';

const ingredient = (id: string, name: string, packs = 1): Ingredient => ({
  name,
  basic: false,
  choices: [
    {
      packs,
      product: {
        id,
        name,
        size: '500 g',
        hundredths: 5000,
        available: true,
        organic: false,
        spice: false,
      },
    },
  ],
});
const INGREDIENTS: Readonly<Record<string, readonly Ingredient[]>> = {
  'beef-burger': [ingredient('1', 'Hakket oksekød'), ingredient('2', 'Boller')],
  'fish-burger': [ingredient('3', 'Fisk')],
};

const setUp = (settings: Partial<FoodPlanSettings> = {}) => {
  const ledger = openGroceryLedger(':memory:');
  ledger.saveLogin('nemlig', 'session 1');
  const history = openDishHistory(':memory:');
  const nemlig = {
    basket: new Map<string, number>(),
    writes: [] as Want[],
    opened: [] as string[],
    failing: new Map<string, StoreError>(),
    /** A limit per customer. */
    most: 99,
  };
  const failureOf = (key: string) => {
    const error = nemlig.failing.get(key);
    return error === undefined ? null : err(error);
  };
  const basketNow = () => ({
    lines: [...nemlig.basket].map(([productId, packs]) => ({ productId, packs, name: productId })),
    total: 0,
    products: 0,
    minimum: 50_000,
    url: 'https://example.test/basket',
  });
  const store: MealStore = {
    dishes: async (shelf) =>
      failureOf(shelf) ??
      ok(
        (shelf === BURGER_SHELF
          ? ['beef-burger', 'fish-burger', 'toast']
          : [`${shelf}-1`, `${shelf}-2`]
        ).map((id) => ({ id, title: id, popular: false })),
      ),
    recipe: async (id, portions) => {
      nemlig.opened.push(`${id}:${portions}`);
      const recipe: Recipe = {
        id,
        title: id,
        url: `https://example.test/${id}`,
        portions,
        minutes: 30,
        ingredients: INGREDIENTS[id] ?? [
          ingredient('1', 'Hakket oksekød', 2),
          ingredient(`only-${id}`, 'Løg'),
        ],
      };
      return failureOf('every recipe') ?? failureOf(id) ?? ok(recipe);
    },
    search: async () => ok([]),
    slots: async () => ok([]),
    basket: async () => failureOf('basket') ?? ok(basketNow()),
    setPacks: async (productId, packs) => {
      const failure = failureOf(productId);
      if (failure !== null) return failure;
      nemlig.writes.push({ productId, packs });
      nemlig.basket.set(productId, Math.min(packs, nemlig.most));
      return ok(basketNow());
    },
  };
  const clock = { now: new Date('2026-12-31T08:00:00Z') };
  const ports: FoodPlanPorts = {
    ledger,
    history,
    connect: () => store,
    now: () => clock.now,
    readSettings: async () =>
      ok({ people: 4, notForUs: [], atHome: [], organicFirst: false, ...settings }),
  };
  return { ledger, history, nemlig, ports, clock };
};

const dishesIn = (text: string) => [...text.matchAll(/^[1-3B]\. (\S+):/gm)].map((m) => m[1]);
const suggested = async (ports: FoodPlanPorts) => {
  const plan = await suggestFoodPlan(ports);
  if (!plan.ok) throw new Error(plan.error.kind);
  return dishesIn(plan.value);
};

describe('the suggestion', () => {
  it('is three dishes for two days and a beef burger for one, and writes nothing', async () => {
    const { ports, nemlig } = setUp();
    const dishes = await suggested(ports);
    expect(dishes).toHaveLength(4);
    expect(dishes[3]).toBe('beef-burger');
    expect(nemlig.opened.filter((o) => o.endsWith(':8'))).toHaveLength(3);
    expect(nemlig.opened).toContain('beef-burger:4');
    expect(nemlig.writes).toEqual([]);
  });

  it('says the same in a retry, and other dishes a week later', async () => {
    const { ports, clock } = setUp();
    const first = await suggested(ports);
    expect(await suggested(ports)).toEqual(first);
    clock.now = new Date('2027-01-07T08:00:00Z');
    const next = await suggested(ports);
    expect(next.slice(0, 3).filter((id) => first.includes(id))).toEqual([]);
  });

  it('leaves out what the household does not eat', async () => {
    const { ports } = setUp({ notForUs: ['løg'] });
    const plan = await suggestFoodPlan(ports);
    expect(plan.ok && plan.value).toContain('None of the dishes fits');
  });

  it('goes on past one odd recipe, but not when every one is odd', async () => {
    const odd: StoreError = { kind: 'unreadable', what: 'a recipe', issues: ['title'] };
    const { ports, nemlig } = setUp();
    const [first = ''] = await suggested(ports);
    nemlig.failing.set(first, odd);
    const rest = await suggested(ports);
    expect(rest).toHaveLength(4);
    expect(rest).not.toContain(first);
    nemlig.failing.set('every recipe', odd);
    expect(await suggestFoodPlan(ports)).toEqual({ ok: false, error: odd });
  });

  it('can be chosen from all dishes', async () => {
    const { ports } = setUp();
    const shelves = await allDishes(ports);
    expect(shelves.ok && shelves.value).toHaveLength(7);
    expect(shelves.ok && shelves.value.at(-1)?.dishes.map(({ id }) => id)).toEqual([
      'beef-burger',
      'fish-burger',
    ]);
  });
});

describe('the scheduled run', () => {
  it('tells what only the user can mend', async () => {
    const { ports, ledger } = setUp();
    const unread = async () => err({ kind: 'missing' } as const);
    expect(await runFoodPlan({ ...ports, readSettings: unread })).toEqual({
      kind: 'message',
      text: '🍲 No food plan: the vault has no note personal/recipes/food-plan.md',
    });
    ledger.endLogin('nemlig', new Date());
    expect(await runFoodPlan(ports)).toMatchObject({
      kind: 'message',
      text: expect.stringContaining('needs a login'),
    });
  });

  it('fails for a retry when the store is down or a sync is under way', async () => {
    const { ports, nemlig, ledger } = setUp();
    nemlig.failing.set('suppe', { kind: 'refused', status: 503 });
    await expect(runFoodPlan(ports)).rejects.toThrow('HTTP 503');
    nemlig.failing.clear();
    const taken = { ...ports, ledger: { ...ledger, claimSync: () => null } };
    await expect(runFoodPlan(taken)).rejects.toThrow('another sync is running');
    expect((await runFoodPlan(ports)).kind).toBe('message');
  });

  it('forgets a login that ended', async () => {
    const { ports, nemlig, ledger } = setUp();
    nemlig.failing.set('basket', { kind: 'login-ended' });
    expect((await runFoodPlan(ports)).kind).toBe('message');
    expect(ledger.login('nemlig').kind).toBe('ended');
  });
});

describe('filling the basket', () => {
  const order = (fields: Partial<Order> = {}): Order => ({
    recipes: [
      { id: 'suppe-1', portions: 8 },
      { id: 'beef-burger', portions: 4 },
    ],
    products: [],
    wishes: { organicFirst: false, atHome: [], buyAlso: [], leaveOut: [] },
    ...fields,
  });

  it('adds what the dishes need together, and nothing the second time', async () => {
    const { ports, nemlig, history } = setUp();
    nemlig.basket.set('own', 1);
    const filled = await fillBasket(ports, order({ products: [{ productId: '2', packs: 1 }] }));
    expect(filled.ok && filled.value.short).toEqual([]);
    const full = { own: 1, '1': 3, 'only-suppe-1': 1, '2': 2 };
    expect(Object.fromEntries(nemlig.basket)).toEqual(full);
    nemlig.writes = [];
    await fillBasket(ports, order({ products: [{ productId: '2', packs: 1 }] }));
    expect(nemlig.writes).toEqual([]);
    expect(history.before(isoDateSchema.parse('2027-01-01'))).toEqual([
      { id: 'beef-burger', day: '2026-12-31', kind: 'bought' },
      { id: 'suppe-1', day: '2026-12-31', kind: 'bought' },
    ]);
  });

  it('tells what the store gave less of or refused, and adds the rest', async () => {
    const { ports, nemlig } = setUp();
    nemlig.most = 2;
    nemlig.failing.set('2', { kind: 'refused', status: 400 });
    const filled = await fillBasket(ports, order());
    expect(filled.ok && filled.value.short).toEqual([
      { productId: '1', packs: 3 },
      { productId: '2', packs: 1 },
    ]);
    expect(nemlig.basket.get('only-suppe-1')).toBe(1);
  });

  it('is finished by a repeat when it broke off', async () => {
    const { ports, nemlig } = setUp();
    nemlig.failing.set('only-suppe-1', { kind: 'unreachable', message: 'no route' });
    expect((await fillBasket(ports, order())).ok).toBe(false);
    nemlig.failing.clear();
    expect((await fillBasket(ports, order())).ok).toBe(true);
    expect(Object.fromEntries(nemlig.basket)).toEqual({ '1': 3, 'only-suppe-1': 1, '2': 1 });
  });

  it.each([
    ['a dish cannot be read', 'beef-burger', { kind: 'refused', status: 404 }],
    ['the basket is nobody’s', 'basket', { kind: 'login-ended' }],
  ] as const)('writes nothing when %s', async (_, key, error) => {
    const { ports, nemlig } = setUp();
    nemlig.failing.set(key, error);
    expect(await fillBasket(ports, order())).toEqual({ ok: false, error });
    expect(nemlig.writes).toEqual([]);
  });

  it('writes nothing when a wish names no ingredient', async () => {
    const { ports, nemlig } = setUp();
    const wishes = { ...order().wishes, leaveOut: ['Fisk'] };
    expect(await fillBasket(ports, order({ wishes }))).toEqual({
      ok: false,
      error: { kind: 'unknown-wish', names: ['Fisk'] },
    });
    expect(nemlig.writes).toEqual([]);
  });
});
