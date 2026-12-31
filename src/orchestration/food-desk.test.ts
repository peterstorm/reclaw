import { describe, expect, it } from 'vitest';
import type { FoodPlanSettings } from '../core/food-plan-note.js';
import type { FoodRequest } from '../core/food-request.js';
import type { StoreError } from '../core/groceries.js';
import { isoDateSchema } from '../core/iso-date.js';
import type { DeliverySlot, MealStore, Recipe } from '../core/meals.js';
import { type Result, err, ok } from '../core/types.js';
import { openDishHistory } from '../infra/dish-history.js';
import { openGroceryLedger } from '../infra/grocery-ledger.js';
import { foodDesk } from './food-desk.js';
import type { FoodPlanPorts } from './food-plan.js';

const dish = (id: string, portions: number): Recipe => ({
  id,
  title: id,
  url: `https://www.nemlig.com/maaltider/opskrift/${id}`,
  portions,
  minutes: 30,
  written: ['300 g ris', '500 g oksebov (eller lam)'],
  ingredients: [
    {
      name: 'ris',
      basic: false,
      leave: null,
      choices: [false, true].map((organic) => ({
        packs: 2,
        product: {
          id: organic ? 'rice-organic' : 'rice',
          name: organic ? 'Ris øko.' : 'Ris',
          size: '1 kg',
          hundredths: organic ? 3000 : 1000,
          available: true,
          organic,
          spice: false,
        },
      })),
    },
    { name: 'oksebov', basic: false, leave: null, choices: [] },
    { name: 'rødvin', basic: false, leave: 'your choice', choices: [] },
    { name: 'salt', basic: true, leave: null, choices: [] },
  ],
});

const setUp = (settings: Partial<FoodPlanSettings> = {}) => {
  const ledger = openGroceryLedger(':memory:');
  ledger.saveLogin('nemlig', 'session');
  const basket = new Map<string, number>();
  const now = () => ({
    lines: [...basket].map(([productId, packs]) => ({ productId, packs, name: productId })),
    total: 0,
    products: [...basket].reduce((sum, [, packs]) => sum + packs * 3000, 0),
    minimum: 50_000,
    url: 'https://www.nemlig.com/kurv',
  });
  const slot = (day: string) => ({
    day: isoDateSchema.parse(day),
    from: 12,
    to: 16,
    hundredths: 0,
    orderBefore: `${day}T00:00`,
  });
  const nemlig = {
    slots: ok([slot('2027-01-01'), slot('2027-01-02')]) as Result<
      readonly DeliverySlot[],
      StoreError
    >,
    down: false,
  };
  const store: MealStore = {
    dishes: async () => ok([]),
    recipe: async (id, portions) =>
      id === 'gone' ? err({ kind: 'refused', status: 404 }) : ok(dish(id, portions)),
    search: async () => ok([]),
    slots: async () => nemlig.slots,
    basket: async () => ok(now()),
    setPacks: async (id, packs) => {
      if (nemlig.down) return err({ kind: 'refused', status: 503 });
      basket.set(id, packs);
      return ok({ kind: 'set' });
    },
  };
  const ports: FoodPlanPorts = {
    ledger,
    history: openDishHistory(':memory:'),
    connect: () => store,
    now: () => new Date('2026-12-31T08:00:00Z'),
    readPage: async () => err({ reason: 'HTTP 404' }),
    readBookmarks: async () => null,
    readWatchlist: async () => err({ kind: 'missing' }),
    readSettings: async () =>
      ok({ people: 4, notForUs: [], atHome: [], organicFirst: true, ...settings }),
  };
  return { ports, basket, nemlig, ask: foodDesk((work) => work(ports)) };
};

const fill = (fields: Partial<Extract<FoodRequest, { kind: 'fill' }>> = {}): FoodRequest => ({
  kind: 'fill',
  dishes: [{ id: 'stew', portions: 8 }],
  beside: [],
  withBurgers: false,
  buyAlso: [],
  leaveOut: [],
  notOrganic: false,
  ...fields,
});

describe('the food desk', () => {
  it('fills the basket and says what is in it, what is not, and when it can come', async () => {
    const { ask } = setUp();
    expect(await ask(fill())).toBe(`🧺 In the basket: stew for 8
• 2 × Ris øko., 1 kg: 60 kr

Not found, get it yourself: oksebov
For you to decide, not in it: rødvin (your choice)
Probably at home, not in it: salt

The basket has 60 kr of products.
440 kr more is needed: nemlig.com delivers from 500 kr.
https://www.nemlig.com/kurv
🚚 Saturday 12-16, 0 kr, order by Friday at midnight
You choose the time and pay.`);
  });

  it('brings what runs low, alone or with a dish, and once', async () => {
    const { ask, basket } = setUp();
    const cola = { productId: '20', packs: 2, name: 'Fizz', atStore: 'Test-Cola, 1 l' };
    const bread = { productId: '21', packs: 1, name: 'Bread', atStore: 'Rugbrød' };
    const both = await ask(fill({ beside: [cola, bread], leaveOut: ['rugbrød'] }));
    expect(both).toContain('🧺 In the basket: stew for 8 and what runs low\n');
    expect(both).toContain('60 kr\n• 2 × Fizz (Test-Cola, 1 l)\n\n');
    expect(both).toContain('Left out: Bread');
    expect([...basket]).toEqual([
      ['rice-organic', 2],
      ['20', 2],
    ]);
    const alone = await ask(fill({ dishes: [], beside: [cola] }));
    expect(alone).toContain('🧺 In the basket: what runs low\n');
    expect(basket.get('20')).toBe(2);
    expect(await ask(fill({ dishes: [], beside: [cola], leaveOut: ['cola'] }))).toContain(
      '🧺 In the basket: nothing new\n',
    );
  });

  it('names what of it the store does not give', async () => {
    const { ask, ports } = setUp();
    const store = ports.connect('', () => {});
    const declining = foodDesk((work) =>
      work({
        ...ports,
        connect: () => ({
          ...store,
          setPacks: async (id, packs) =>
            id === '20' ? ok({ kind: 'declined', status: 400 }) : store.setPacks(id, packs),
        }),
      }),
    );
    const cola = { productId: '20', packs: 2, name: 'Fizz', atStore: 'Test-Cola, 1 l' };
    expect(await declining(fill({ beside: [cola] }))).toContain(
      'Less than needed, sold out or limited: Fizz',
    );
    expect(await ask(fill())).not.toContain('Fizz');
  });

  it('does not call a time that could not be read a time that is not left', async () => {
    const { ask, nemlig } = setUp();
    nemlig.slots = err({ kind: 'refused', status: 503 });
    const unread = await ask(fill());
    expect(unread).toContain(
      '🚚 The delivery times could not be read: nemlig.com answered HTTP 503',
    );
    expect(unread).toContain('https://www.nemlig.com/kurv');
    expect(unread).not.toContain('no time left');
    nemlig.slots = ok([]);
    expect(await ask(fill())).toContain('🚚 nemlig.com has no time left that fits.');
  });

  it('does not call a store that is down a product that is sold out', async () => {
    const { ask, nemlig } = setUp();
    nemlig.down = true;
    expect(await ask(fill())).toBe('🍲 That did not work: nemlig.com answered HTTP 503');
  });

  it('warns of what the note says is not for the household, and does as it was told', async () => {
    const { ask, basket } = setUp({ notForUs: ['lam', 'fisk'] });
    const warning = '⚠️ stew has what your note says is not for you: lam';
    expect(await ask({ kind: 'price', id: 'stew', portions: null })).toContain(warning);
    expect(await ask(fill())).toContain(warning);
    expect(basket.size).toBe(1);
  });

  it('gives the same basket when asked twice', async () => {
    const { ask, basket } = setUp();
    expect(await ask(fill())).toBe(await ask(fill()));
    expect([...basket]).toEqual([['rice-organic', 2]]);
  });

  it('has burgers delivered on Friday, and buys what is not organic when told to', async () => {
    const { ask, basket } = setUp();
    expect(await ask(fill({ withBurgers: true, notOrganic: true }))).toContain('🚚 Friday 12-16');
    expect([...basket.keys()]).toEqual(['rice']);
  });

  it('adds nothing when a wish names nothing', async () => {
    const { ask, basket } = setUp();
    expect(await ask(fill({ leaveOut: ['fisk'] }))).toBe(
      '🍲 That did not work: nothing of it is called fisk. Nothing was added.',
    );
    expect(basket.size).toBe(0);
  });

  it('prices a dish for a weekend unless told otherwise, as an offer that can be chosen', async () => {
    const { ask, basket } = setUp();
    const priced = await ask({ kind: 'price', id: 'stew', portions: null });
    expect(priced).toMatch(/^🍲 What it needs\n1\. stew: 30 min, about 60 kr for 8 portions/);
    expect(await ask({ kind: 'price', id: 'stew', portions: 2 })).toContain('for 2 portions');
    expect(basket.size).toBe(0);
  });

  it('shows the basket', async () => {
    const { ask } = setUp();
    await ask(fill());
    expect(await ask({ kind: 'basket' })).toContain('• 2 × rice-organic\nThe basket has 60 kr');
  });

  it('says why something did not work', async () => {
    const { ask, ports } = setUp();
    expect(await ask({ kind: 'price', id: 'gone', portions: null })).toContain('HTTP 404');
    const unread = foodDesk((work) =>
      work({ ...ports, readSettings: async () => err({ kind: 'no-people' }) }),
    );
    expect(await unread(fill())).toContain('"## People" needs a line');
    expect(await unread({ kind: 'plan' })).toContain('"## People" needs a line');
  });
});
