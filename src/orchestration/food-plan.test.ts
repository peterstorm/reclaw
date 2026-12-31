import { describe, expect, it } from 'vitest';
import type { FoodPlanSettings } from '../core/food-plan-note.js';
import { BURGER_SHELF } from '../core/food-plan.js';
import type { Receipt, StoreError } from '../core/groceries.js';
import type { Watchlist, WatchlistError } from '../core/grocery-watchlist.js';
import type { Found } from '../core/ingredients.js';
import { isoDateSchema } from '../core/iso-date.js';
import type { Ingredient, MealStore, Recipe, Want } from '../core/meals.js';
import { type Result, err, ok } from '../core/types.js';
import { openDishHistory } from '../infra/dish-history.js';
import { openGroceryLedger } from '../infra/grocery-ledger.js';
import {
  type FoodPlanPorts,
  type Order,
  allDishes,
  describeFillError,
  fillBasket,
  runFoodPlan,
  suggestFoodPlan,
} from './food-plan.js';

const ingredient = (id: string, name: string, packs = 1): Ingredient => ({
  name,
  basic: false,
  leave: null,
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
const FOUND: Readonly<Record<string, readonly Found[]>> = {
  løg: ingredient('10', 'Løg').choices.map(({ product }) => ({
    product,
    holds: { unit: 'g', count: 500 },
    shelf: 'Grov grønt',
  })),
  paprika: ingredient('11', 'Paprika').choices.map(({ product }) => ({
    product: { ...product, spice: true },
    holds: { unit: 'g', count: 40 },
    shelf: 'Krydderier',
  })),
};
/** What the store answers to a number: that product. */
const BY_NUMBER: Readonly<Record<string, readonly Found[]>> = {
  '10': FOUND.løg ?? [],
  '11': FOUND.paprika ?? [],
};
const page = (title: string, ...lines: readonly string[]) =>
  `<script type="application/ld+json">${JSON.stringify({
    '@type': 'Recipe',
    name: title,
    recipeYield: '4 personer',
    recipeIngredient: lines,
  })}</script>`;
const INGREDIENTS = new Map<string, readonly Ingredient[]>([
  ['beef-burger', [ingredient('1', 'Hakket oksekød'), ingredient('2', 'Boller')]],
  ['fish-burger', [ingredient('3', 'Fisk')]],
]);

const setUp = (settings: Partial<FoodPlanSettings> = {}) => {
  const ledger = openGroceryLedger(':memory:');
  ledger.saveLogin('nemlig', 'session 1');
  const history = openDishHistory(':memory:');
  const nemlig = {
    basket: new Map<string, number>(),
    writes: [] as Want[],
    opened: [] as string[],
    searched: [] as string[],
    failing: new Map<string, StoreError>(),
    /** Products the store does not give. */
    declined: new Set<string>(),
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
        written: [],
        ingredients: INGREDIENTS.get(id) ?? [
          ingredient('1', 'Hakket oksekød', 2),
          ingredient(`only-${id}`, 'Løg'),
        ],
      };
      return failureOf('every recipe') ?? failureOf(id) ?? ok(recipe);
    },
    search: async (text) => {
      nemlig.searched.push(text);
      return failureOf('search') ?? ok(FOUND[text] ?? BY_NUMBER[text] ?? []);
    },
    slots: async () => ok([]),
    basket: async () => failureOf('basket') ?? ok(basketNow()),
    setPacks: async (productId, packs) => {
      const failure = failureOf(productId);
      if (failure !== null) return failure;
      if (nemlig.declined.has(productId)) return ok({ kind: 'declined', status: 400 });
      nemlig.writes.push({ productId, packs });
      nemlig.basket.set(productId, Math.min(packs, nemlig.most));
      return ok({ kind: 'set' });
    },
  };
  const pages = new Map<string, string>();
  const notes = {
    bookmarks: null as string | null,
    watchlist: ok({
      shops: [],
      products: [],
      notFollowed: [],
      weeklyBudget: null,
      weeklyPurchases: null,
    }) as Result<Watchlist, WatchlistError>,
  };
  const clock = { now: new Date('2026-12-31T08:00:00Z') };
  const ports: FoodPlanPorts = {
    ledger,
    history,
    connect: () => store,
    now: () => clock.now,
    readPage: async (url) => {
      const html = pages.get(url);
      return html === undefined ? err({ reason: 'HTTP 404' }) : ok(html);
    },
    readBookmarks: async () => notes.bookmarks,
    readWatchlist: async () => notes.watchlist,
    readSettings: async () =>
      ok({ people: 4, notForUs: [], atHome: [], organicFirst: false, ...settings }),
  };
  return { ledger, history, nemlig, ports, clock, pages, notes };
};

const dishesIn = (text: string) => [...text.matchAll(/^[1-3B]\. (\S+):/gm)].map((m) => m[1]);
const planOf = async (ports: FoodPlanPorts): Promise<string> => {
  const plan = await suggestFoodPlan(ports);
  if (!plan.ok) throw new Error(plan.error.kind);
  return plan.value.text;
};
const suggested = async (ports: FoodPlanPorts) => dishesIn(await planOf(ports));
const sent = async (ports: FoodPlanPorts) => {
  const run = await runFoodPlan(ports);
  return run.kind === 'message' ? dishesIn(run.text) : [];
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
    const first = await sent(ports);
    expect(await sent(ports)).toEqual(first);
    clock.now = new Date('2027-01-07T08:00:00Z');
    const next = await sent(ports);
    expect(next.slice(0, 3).filter((id) => first.includes(id))).toEqual([]);
  });

  it('is only looked at from chat, which changes nothing about the one on Thursday', async () => {
    const { ports, history } = setUp();
    await suggested(ports);
    expect(history.before(isoDateSchema.parse('2027-01-01'))).toEqual([]);
    const dishes = await sent(ports);
    expect(
      history
        .before(isoDateSchema.parse('2027-01-01'))
        .map(({ id }) => id)
        .sort(),
    ).toEqual([...dishes].sort());
  });

  it('passes over a dish of which the store lacks too much', async () => {
    const usual = await suggested(setUp().ports);
    const [first = ''] = usual;
    const lacking = ['x', 'y', 'z'].map((name) => ({ ...ingredient('0', name), choices: [] }));
    INGREDIENTS.set(first, lacking);
    const dishes = await suggested(setUp().ports);
    INGREDIENTS.delete(first);
    expect(dishes).toHaveLength(4);
    expect(dishes).not.toContain(first);
  });

  it('has no dish, and not an odd one to blame, when the others were read and do not fit', async () => {
    const { ports, nemlig } = setUp({ notForUs: ['løg'] });
    nemlig.failing.set('suppe-1', { kind: 'unreadable', what: 'a recipe', issues: ['title'] });
    nemlig.failing.set('suppe-2', { kind: 'unreadable', what: 'a recipe', issues: ['title'] });
    expect(await planOf(ports)).toContain('None of the dishes fits');
  });

  it('leaves out what the household does not eat', async () => {
    const { ports } = setUp({ notForUs: ['løg'] });
    expect(await planOf(ports)).toContain('None of the dishes fits');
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

describe('what runs low', () => {
  /** Bought every ten days until three weeks ago, so it has run out. */
  const receipts: readonly Receipt[] = ['2026-11-20', '2026-11-30', '2026-12-10'].map((date) => ({
    store: 'coop',
    id: date,
    date: isoDateSchema.parse(date),
    hundredths: 4000,
    lines: ['OAT DRINK', 'RICE MILK', 'OATS', 'RYE BREAD'].map((name) => ({
      productId: name,
      name,
      description: '',
      group: '',
      quantity: 1,
      hundredths: 2000,
    })),
  }));
  const follow = (name: string, ...numbers: readonly string[]) => ({
    name,
    priceIds: [],
    boughtAs: [
      { store: 'coop' as const, name },
      ...numbers.map((number) => ({ store: 'nemlig' as const, name: number })),
    ],
  });
  const setUpLow = () => {
    const all = setUp();
    for (const receipt of receipts) all.ledger.saveReceipt(receipt);
    all.notes.watchlist = ok({
      shops: [],
      products: [
        follow('oat drink', '10'),
        follow('rice milk', '11'),
        follow('oats', '12'),
        follow('rye bread'),
      ],
      notFollowed: [],
      weeklyBudget: null,
      weeklyPurchases: null,
    });
    return all;
  };
  it('is offered at the price of the store, and what has no number there is named', async () => {
    const all = setUpLow();
    const text = await planOf(all.ports);
    expect(all.nemlig.searched).toEqual(['10', '11', '12']);
    expect(text).toContain('• 1 × oat drink: 50 kr, usually 20 kr (Løg, 500 g, no. 10)');
    expect(text).toContain('• 1 × rice milk: 50 kr, usually 20 kr (Paprika, 500 g, no. 11)');
    expect(text).toContain('no product with this number, ask me to find it: oats (12)');
    expect(text).toContain('in your note yet, ask me to find it: rye bread');
    expect(all.nemlig.writes).toEqual([]);
  });

  it.each([
    ['the note', 'grocery-watchlist'],
    ['the store', 'HTTP 503'],
  ])('is told and stops no plan when %s cannot be read', async (what, reason) => {
    const all = setUpLow();
    if (what === 'the note') all.notes.watchlist = err({ kind: 'missing' });
    else all.nemlig.failing.set('search', { kind: 'refused', status: 503 });
    const text = await planOf(all.ports);
    expect(dishesIn(text)).toHaveLength(4);
    expect(text).toMatch(new RegExp(`What runs low could not be read this time: .*${reason}`));
  });

  it('tells that the login ended when it ends there', async () => {
    const { ports, nemlig, ledger } = setUpLow();
    nemlig.failing.set('search', { kind: 'login-ended' });
    expect((await suggestFoodPlan(ports)).ok).toBe(false);
    expect(ledger.login('nemlig').kind).toBe('ended');
  });
});

describe('a dish of a recipe site', () => {
  const STEW = 'https://mummum.dk/kyllingegryde/';
  const KORMA = 'https://www.valdemarsro.dk/kyllinge-korma/';
  const LISTING = 'https://www.valdemarsro.dk/gryderetter/';

  it('takes a place in the plan, and so does one of the bookmarks', async () => {
    const { ports, pages, notes, nemlig } = setUp();
    notes.bookmarks = `- [Stew](${STEW})\n- [Fish](https://mummum.dk/laks/)`;
    pages.set(STEW, page('Kyllingegryde', '2 løg'));
    pages.set(LISTING, `<a href="/kyllinge-korma/">Korma</a><a href="${STEW}">Stew</a>`);
    pages.set(KORMA, page('Korma', '400 g løg'));
    const plan = await planOf(ports);
    expect(plan).toMatch(/^2\. Kyllingegryde \(your bookmark\): about 50 kr for 8 portions/m);
    expect(plan).toMatch(/^3\. Korma: about 100 kr for 8 portions/m);
    expect(plan).toContain('Could not be read this time: Mummum, Arla, Ullas Opskrifter.');
    expect(nemlig.searched).toEqual(['løg']);
  });

  it('leaves its place to the store when no page can be read', async () => {
    const { ports, notes } = setUp();
    notes.bookmarks = `[Stew](${STEW})`;
    const plan = await planOf(ports);
    expect(dishesIn(plan)).toHaveLength(4);
    expect(plan).toContain('your bookmarks.');
  });

  it('stops the plan when it is the store that fails', async () => {
    const { ports, pages, notes, nemlig } = setUp();
    notes.bookmarks = `[Stew](${STEW})`;
    pages.set(STEW, page('Kyllingegryde', '2 løg'));
    nemlig.failing.set('search', { kind: 'refused', status: 503 });
    expect(await suggestFoodPlan(ports)).toEqual({
      ok: false,
      error: { kind: 'refused', status: 503 },
    });
  });

  it('goes into the basket like one of the store', async () => {
    const { ports, pages, nemlig } = setUp();
    pages.set(STEW, page('Kyllingegryde', '800 g løg', '1 tsk salt', '2 dl rødvin'));
    const wishes = { organicFirst: false, atHome: [], buyAlso: [], leaveOut: [] };
    const recipes = [{ id: STEW, portions: 8 }];
    const filled = await fillBasket(ports, { recipes, beside: [], products: [], wishes });
    expect(filled.ok && filled.value.list).toMatchObject({
      atHome: ['salt'],
      yours: ['rødvin (your choice)'],
      unavailable: [],
    });
    expect(Object.fromEntries(nemlig.basket)).toEqual({ '10': 4 });
  });

  it('is not suggested for a word that only its page has', async () => {
    const { ports, pages, notes } = setUp({ notForUs: ['pinjekerner'] });
    notes.bookmarks = `[Stew](${STEW})`;
    pages.set(STEW, page('Kyllingegryde', '2 løg', '100 g pesto (med pinjekerner)'));
    expect(await planOf(ports)).not.toContain('Kyllingegryde');
  });

  it('brings a spice only when the user asks for it, and then looks for it', async () => {
    const { ports, pages, nemlig } = setUp();
    pages.set(STEW, page('Kyllingegryde', '800 g løg', '1 tsk paprika'));
    const wishes = { organicFirst: false, atHome: [], buyAlso: ['paprika'], leaveOut: [] };
    const recipes = [{ id: STEW, portions: 4 }];
    const filled = await fillBasket(ports, { recipes, beside: [], products: [], wishes });
    expect(filled.ok && filled.value.list.unavailable).toEqual([]);
    expect(Object.fromEntries(nemlig.basket)).toEqual({ '10': 2, '11': 1 });
  });

  it.each([
    ['is gone', undefined, 'HTTP 404'],
    ['has no recipe', '<p>Moved</p>', 'there is no recipe on it'],
  ])('is an error when its page %s', async (_, html, reason) => {
    const { ports, pages, nemlig } = setUp();
    if (html !== undefined) pages.set(STEW, html);
    const wishes = { organicFirst: false, atHome: [], buyAlso: [], leaveOut: [] };
    const order = { recipes: [{ id: STEW, portions: 8 }], beside: [], products: [], wishes };
    expect(await fillBasket(ports, order)).toEqual({
      ok: false,
      error: { kind: 'no-page', url: STEW, reason },
    });
    expect(nemlig.writes).toEqual([]);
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
    beside: [],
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
    nemlig.declined.add('2');
    const short = [
      { productId: '1', packs: 3 },
      { productId: '2', packs: 1 },
    ];
    const filled = await fillBasket(ports, order());
    expect(filled.ok && filled.value.short).toEqual(short);
    expect(nemlig.basket.get('only-suppe-1')).toBe(1);
    // Also when the repeat has only those left to ask for.
    const again = await fillBasket(ports, order());
    expect(again.ok && again.value.short).toEqual(short);
  });

  it('is no success when the store gives none of it, and none of it counts as bought', async () => {
    const { ports, nemlig, history } = setUp();
    for (const id of ['1', '2', 'only-suppe-1']) nemlig.declined.add(id);
    expect(await fillBasket(ports, order())).toEqual({
      ok: false,
      error: { kind: 'refused', status: 400 },
    });
    expect(history.before(isoDateSchema.parse('2027-01-01'))).toEqual([]);
  });

  it('tells of one product alone that it is short, and not that the store failed', async () => {
    const { ports, nemlig } = setUp();
    nemlig.declined.add('7');
    const products = [{ productId: '7', packs: 1 }];
    const filled = await fillBasket(ports, order({ recipes: [], products }));
    expect(filled.ok && filled.value.short).toEqual(products);
  });

  it.each([403, 429, 500, 503])('stops at HTTP %i, and says what was added', async (status) => {
    const { ports, nemlig, history } = setUp();
    nemlig.failing.set('only-suppe-1', { kind: 'refused', status });
    const filled = await fillBasket(ports, order());
    expect(filled).toEqual({
      ok: false,
      error: { kind: 'partly', added: 1, error: { kind: 'refused', status } },
    });
    expect(!filled.ok && describeFillError(filled.error)).toBe(
      `1 product was added before it failed. Send your choice again for the rest: nothing is added twice. The reason: nemlig.com answered HTTP ${status}`,
    );
    expect(history.before(isoDateSchema.parse('2027-01-01'))).toEqual([]);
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
