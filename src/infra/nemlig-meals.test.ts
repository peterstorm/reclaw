import { describe, expect, it } from 'vitest';
import { nemligMeals } from './nemlig-meals.js';

// The shapes are those of real answers, with invented products.

const SITE = 'https://www.nemlig.com';
const SERVICES = 'https://webapi.prod.knl.nemlig.it';
const DISHES = `${SERVICES}/productbff/api/web/meals/allRecipes`;
const PRODUCTS = `${SERVICES}/productbff/api/web/meals/recipeProductDialog`;
const DETAILS = `${SERVICES}/productbff/api/web/meals/recipeDetails/stew-1`;
const BASKET = `${SITE}/webapi/basket/GetBasket`;
const ADD = `${SITE}/webapi/basket/AddToBasket`;
const SLOTS = `${SITE}/webapi/v2/Delivery/GetDeliveryDays`;

type Asked = { readonly url: URL; readonly init: RequestInit | undefined };
type Answers = Readonly<Record<string, () => Response>>;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const setUp = (answers: Answers) => {
  const asked: Asked[] = [];
  const all: Answers = {
    [`${SITE}/webapi/Token`]: () => json({ access_token: 'token-1' }),
    [`${SITE}/webapi/AntiForgery`]: () => json({ Value: 'form-1' }),
    ...answers,
  };
  const fetch = async (address: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(address);
    asked.push({ url, init });
    return all[`${url.origin}${url.pathname}`]?.() ?? new Response('', { status: 404 });
  };
  const sessions: string[] = [];
  const store = nemligMeals(fetch, '.ASPXAUTH=abc', (session) => sessions.push(session));
  const headers = (at: number) => new Headers(asked[at]?.init?.headers);
  return { store, asked, headers, sessions };
};

const product = (id: string, title: string, fields: Record<string, unknown> = {}) => ({
  id,
  title,
  description: '500 g',
  price: 4995,
  certificates: [],
  availability: { type: 'Available' },
  tracking: { item_category3: 'Kød' },
  ...fields,
});

const basket = (fields: Record<string, unknown> = {}) => ({
  Email: 'someone@example.test',
  Lines: [{ Id: '100', Name: 'Test Onion', Quantity: 2 }],
  Recipes: [],
  TotalProductsPrice: 36.5,
  TotalPrice: 77.45,
  MinimumOrderTotal: 500,
  ...fields,
});

describe('the dishes of a shelf', () => {
  const answer = {
    requestedCategory: {
      recipes: [
        { id: 'stew-1', title: 'Stew', generalFilters: [{ path: 'populaer' }] },
        { id: 'stew-2', title: 'Other', generalFilters: null, highlightedFilters: [] },
      ],
    },
  };

  it('are asked for with the token and without the cookies of the login', async () => {
    const { store, asked, headers } = setUp({ [DISHES]: () => json(answer) });
    expect(await store.dishes('suppe', 'family')).toEqual({
      ok: true,
      value: [
        { id: 'stew-1', title: 'Stew', popular: true },
        { id: 'stew-2', title: 'Other', popular: false },
      ],
    });
    expect(asked[1]?.url.searchParams.get('categoryPath')).toBe('aftensmad/suppe');
    expect(asked[1]?.url.searchParams.get('filters')).toBe('familievenlig');
    expect(headers(1).get('Authorization')).toBe('Bearer token-1');
    expect(headers(1).get('Cookie')).toBeNull();
  });

  it('use one token for all requests', async () => {
    const { store, asked } = setUp({ [DISHES]: () => json(answer) });
    await store.dishes('suppe', 'all');
    await store.dishes('lasagne', 'all');
    expect(asked.map(({ url }) => url.pathname.split('/').at(-1))).toEqual([
      'Token',
      'allRecipes',
      'allRecipes',
    ]);
    expect(asked[1]?.url.searchParams.has('filters')).toBe(false);
  });

  it('do not end the login when the service refuses the token', async () => {
    const { store } = setUp({ [DISHES]: () => json({}, 401) });
    expect(await store.dishes('suppe', 'all')).toEqual({
      ok: false,
      error: { kind: 'refused', status: 401 },
    });
  });

  it('are an error when one could not be put into an address', async () => {
    const odd = { requestedCategory: { recipes: [{ id: '../x', title: 'Odd' }] } };
    const { store } = setUp({ [DISHES]: () => json(odd) });
    const read = await store.dishes('suppe', 'all');
    expect(!read.ok && read.error.kind).toBe('unreadable');
  });
});

describe('a recipe', () => {
  const answers = {
    [PRODUCTS]: () =>
      json({
        title: 'Stew ',
        servings: 8,
        includedProducts: [
          {
            ingredientTitle: 'Beef',
            item: { quantity: 2, product: product('1', 'Beef') },
            alternatives: [
              { quantity: 2, product: product('2', 'Beef øko.') },
              {
                quantity: 1,
                product: product('3', 'Beef', { certificates: [{ type: 'dkOrganic' }] }),
              },
              { quantity: 1, product: product('4', 'Beef', { availability: { type: 'SoldOut' } }) },
            ],
          },
          {
            ingredientTitle: 'Cumin',
            item: {
              quantity: 1,
              product: product('5', 'Cumin', { tracking: { item_category3: 'Krydderier' } }),
            },
            alternatives: null,
          },
        ],
        selfSuppliedProducts: [{ ingredientTitle: 'Salt', item: null, alternatives: [] }],
      }),
    [DETAILS]: () => json({ durationTotal: { from: 45 } }),
  };

  it('has its products for the portions, and marks organic, spices and what is sold out', async () => {
    const { store, asked } = setUp(answers);
    const read = await store.recipe('stew-1', 8);
    if (!read.ok) throw new Error(read.error.kind);
    const { ingredients, ...rest } = read.value;
    expect(rest).toEqual({
      id: 'stew-1',
      title: 'Stew',
      url: 'https://www.nemlig.com/maaltider/opskrift/stew-1',
      portions: 8,
      minutes: 45,
      written: ['Beef', 'Cumin', 'Salt'],
    });
    expect(asked[1]?.url.searchParams.get('servings')).toBe('8');
    expect(ingredients.map(({ name, basic }) => [name, basic])).toEqual([
      ['Beef', false],
      ['Cumin', false],
      ['Salt', true],
    ]);
    const products = ingredients.flatMap(({ choices }) => choices.map((c) => c.product));
    expect(products.filter((p) => p.organic).map(({ id }) => id)).toEqual(['2', '3']);
    expect(products.filter((p) => !p.available).map(({ id }) => id)).toEqual(['4']);
    expect(products.filter((p) => p.spice).map(({ id }) => id)).toEqual(['5']);
    expect(ingredients[0]?.choices[0]).toMatchObject({ packs: 2, product: { hundredths: 4995 } });
  });

  it('is not asked for by a number that is none', async () => {
    const { store, asked } = setUp(answers);
    const read = await store.recipe('../../basket', 8);
    expect(!read.ok && read.error.kind).toBe('unreadable');
    expect(asked).toEqual([]);
  });
});

describe('the delivery times', () => {
  it('are those that can still be chosen', async () => {
    const hour = {
      Date: '2027-01-01T00:00:00',
      StartHour: 12,
      EndHour: 17,
      DeliveryPrice: 11,
      Availability: 0,
      Deadline: '2027-01-01T00:00:00',
    };
    const { store } = setUp({
      [SLOTS]: () => json({ DayRangeHours: [{ DayHours: [hour, { ...hour, Availability: 2 }] }] }),
    });
    expect(await store.slots(8)).toEqual({
      ok: true,
      value: [
        {
          day: '2027-01-01',
          from: 12,
          to: 17,
          hundredths: 1100,
          orderBefore: '2027-01-01T00:00',
        },
      ],
    });
  });
});

describe('the basket', () => {
  it('has the single products and those of recipes', async () => {
    const { store } = setUp({
      [BASKET]: () =>
        json(
          basket({
            Recipes: [{ RecipeLineItems: [{ Id: 200, Name: 'Test Beef', Quantity: 1 }] }],
            Lines: [
              { Id: '100', Name: 'Test Onion', Quantity: 2 },
              { Id: '300', Name: 'Taken out', Quantity: 0 },
            ],
          }),
        ),
    });
    expect(await store.basket()).toEqual({
      ok: true,
      value: {
        lines: [
          { productId: '100', name: 'Test Onion', packs: 2 },
          { productId: '200', name: 'Test Beef', packs: 1 },
        ],
        products: 3650,
        total: 7745,
        minimum: 50_000,
        url: 'https://www.nemlig.com/kurv',
      },
    });
  });

  it('of nobody means that the login has ended', async () => {
    const { store } = setUp({ [BASKET]: () => json(basket({ Email: null })) });
    expect(await store.basket()).toEqual({ ok: false, error: { kind: 'login-ended' } });
  });

  it.each(['Lines', 'Recipes'])('is not taken for an empty one without %s', async (field) => {
    const { store } = setUp({ [BASKET]: () => json(basket({ [field]: undefined })) });
    const read = await store.basket();
    expect(!read.ok && read.error.kind).toBe('unreadable');
    const empty = setUp({ [BASKET]: () => json(basket({ Lines: null, Recipes: null })) });
    const none = await empty.store.basket();
    expect(none.ok && none.value.lines).toEqual([]);
  });

  it.each([
    [400, { ok: true, value: { kind: 'declined', status: 400 } }],
    [404, { ok: true, value: { kind: 'declined', status: 404 } }],
    [409, { ok: true, value: { kind: 'declined', status: 409 } }],
    [422, { ok: true, value: { kind: 'declined', status: 422 } }],
    [403, { ok: false, error: { kind: 'refused', status: 403 } }],
    [429, { ok: false, error: { kind: 'refused', status: 429 } }],
    [500, { ok: false, error: { kind: 'refused', status: 500 } }],
    [503, { ok: false, error: { kind: 'refused', status: 503 } }],
  ])('does not take HTTP %i for something else', async (status, expected) => {
    const { store } = setUp({ [ADD]: () => json({}, status) });
    expect(await store.setPacks('100', 2)).toEqual(expected);
  });

  it('is not changed without a form token, which is no word about the product', async () => {
    const { store, asked } = setUp({
      [`${SITE}/webapi/AntiForgery`]: () => json({}, 400),
      [ADD]: () => json({}),
    });
    expect(await store.setPacks('100', 2)).toEqual({
      ok: false,
      error: { kind: 'refused', status: 400 },
    });
    expect(asked.some(({ init }) => init?.method === 'POST')).toBe(false);
  });

  it('is changed by one request that sets the number of packs', async () => {
    const { store, asked, headers } = setUp({ [ADD]: () => json(basket()) });
    expect(await store.setPacks('100', 2)).toEqual({ ok: true, value: { kind: 'set' } });
    const posts = asked.filter(({ init }) => init?.method === 'POST');
    expect(posts.map(({ url }) => url.pathname)).toEqual(['/webapi/basket/AddToBasket']);
    expect(JSON.parse(String(posts[0]?.init?.body))).toEqual({
      ProductId: '100',
      quantity: 2,
      AffectPartialQuantity: false,
      disableQuantityValidation: false,
    });
    expect(headers(2).get('X-XSRF-TOKEN')).toBe('form-1');
    expect(headers(2).get('Authorization')).toBe('Bearer token-1');
  });
});

it('searches with the delivery of the basket', async () => {
  const { store, asked } = setUp({
    [`${SITE}/webapi/v2/AppSettings/Website`]: () =>
      json({ CombinedProductsAndSitecoreTimestamp: 'stamp' }),
    [BASKET]: () => json({ TimeslotUtc: '2027010111', DeliveryZoneId: 1 }),
    [`${SERVICES}/searchgateway/api/search`]: () =>
      json({
        Products: {
          Products: [
            {
              Id: '100',
              Name: 'Rødløg øko.',
              Description: '750 g',
              Price: 18,
              UnitPriceCalc: 24,
              UnitPriceLabel: 'kr/kg',
              ProductSubGroupName: 'Krydderier, glas',
            },
            {
              Id: '101',
              Name: 'Rødløg',
              Price: 12,
              Availability: { IsDeliveryAvailable: true, IsAvailableInStock: false },
            },
          ],
        },
      }),
  });
  const found = await store.search('rødløg & løg');
  expect(found.ok && found.value).toMatchObject([
    {
      product: { id: '100', hundredths: 1800, organic: true, available: true, spice: true },
      holds: { unit: 'g', count: 750 },
      shelf: 'Krydderier, glas',
    },
    { product: { id: '101', size: '', organic: false, available: false }, holds: null, shelf: '' },
  ]);
  const query = asked.at(-1)?.url.searchParams;
  expect([query?.get('query'), query?.get('timestamp'), query?.get('timeslotUtc')]).toEqual([
    'rødløg & løg',
    'stamp',
    '2027010111',
  ]);
});
