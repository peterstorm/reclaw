// ─── nemlig.com meals adapter ─────────────────────────────────────────────────
//
// Recipes, delivery times and the basket, with the login that also reads the orders (ADR 0030). It can
// change the basket and nothing else: there is no call here that orders, pays or chooses a time.

import { z } from 'zod';
import { type StoreError, parseAnswer } from '../core/groceries.js';
import type { MealStore } from '../core/meals.js';
import {
  DECLINES,
  RECIPE_ID,
  basketSchema,
  deliveryZoneSchema,
  detailsSchema,
  dishesSchema,
  productsSchema,
  recipeOf,
  searchSchema,
  siteSchema,
  slotsSchema,
} from '../core/nemlig-meals.js';
import { antiForgerySchema, tokenSchema } from '../core/nemlig.js';
import { type Result, err, ok } from '../core/types.js';
import type { HttpFetch } from './http-fetch.js';
import { SITE, loggedInVisit } from './nemlig.js';
import { requestStore } from './store-request.js';

/** nemlig's services beside the website. They get the token, never the cookies of the login. */
const SERVICES = 'https://webapi.prod.knl.nemlig.it';
const RECIPES = '/productbff/api/web';
/** More dishes than any shelf has. */
const MOST_DISHES = 100;
const ALTERNATIVES = 10;
const FOUND = 30;

type Call = ReturnType<typeof loggedInVisit>;
type Answer<T> = Promise<Result<T, StoreError>>;
type Query = Readonly<Record<string, string | number>>;

/** Ask once, and give the same answer for the rest of the visit. A failure is asked again. */
const once = <T>(ask: () => Answer<T>): (() => Answer<T>) => {
  let known: Result<T, StoreError> | null = null;
  return async () => {
    if (known?.ok) return known;
    known = await ask();
    return known;
  };
};

/** Good for five minutes, which is longer than any command here takes. */
const accessTokenOf = (call: Call) =>
  once(async (): Answer<string> => {
    const answer = await call('the access token', tokenSchema, '/webapi/Token');
    return answer.ok ? ok(answer.value.access_token) : answer;
  });

/** What a search has to say about the site and the delivery. */
const deliveryOf = (call: Call) =>
  once(async (): Answer<Query> => {
    const site = await call('the site', siteSchema, '/webapi/v2/AppSettings/Website');
    if (!site.ok) return site;
    const zone = await call('the basket', deliveryZoneSchema, '/webapi/basket/GetBasket');
    if (!zone.ok) return zone;
    return ok({
      timestamp: site.value.CombinedProductsAndSitecoreTimestamp,
      timeslotUtc: zone.value.TimeslotUtc,
      deliveryZoneId: zone.value.DeliveryZoneId,
    });
  });

/** A question to one of the services beside the website. */
const askWith =
  (fetch: HttpFetch, accessToken: () => Answer<string>) =>
  async <S extends z.ZodTypeAny>(
    what: string,
    schema: S,
    path: string,
    query: Query = {},
  ): Answer<z.output<S>> => {
    const bearer = await accessToken();
    if (!bearer.ok) return bearer;
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(query)) params.set(name, String(value));
    const answer = await requestStore(fetch, `${SERVICES}${path}?${params}`, {
      headers: { Authorization: `Bearer ${bearer.value}` },
    });
    if (!answer.ok) return answer;
    const { status, body } = answer.value;
    // Also a 401: it is about the token, and says nothing about the login.
    return status === 200 ? parseAnswer(what, schema, body) : err({ kind: 'refused', status });
  };
type Ask = ReturnType<typeof askWith>;

const recipesOf = (ask: Ask): Pick<MealStore, 'dishes' | 'recipe'> => ({
  dishes: async (shelf, whose) => {
    const found = await ask('the dishes', dishesSchema, `${RECIPES}/meals/allRecipes`, {
      skip: 0,
      take: MOST_DISHES,
      categoryPath: `aftensmad/${shelf}`,
      ...(whose === 'family' ? { filters: 'familievenlig' } : {}),
    });
    return found.ok ? ok(found.value.requestedCategory.recipes) : found;
  },
  recipe: async (id, portions) => {
    if (!RECIPE_ID.test(id))
      return err({ kind: 'unreadable', what: 'the recipe number', issues: [id] });
    const what = `the recipe ${id}`;
    const products = await ask(what, productsSchema, `${RECIPES}/meals/recipeProductDialog`, {
      recipeId: id,
      maxProductsPerIngredient: ALTERNATIVES,
      servings: portions,
    });
    if (!products.ok) return products;
    const details = await ask(what, detailsSchema, `${RECIPES}/meals/recipeDetails/${id}`);
    return details.ok ? ok(recipeOf(id, products.value, details.value)) : details;
  },
});

const searchWith =
  (ask: Ask, delivery: () => Answer<Query>): MealStore['search'] =>
  async (text) => {
    const where = await delivery();
    if (!where.ok) return where;
    const found = await ask('the search', searchSchema, '/searchgateway/api/search', {
      query: text,
      take: FOUND,
      skip: 0,
      recipeCount: 0,
      ...where.value,
    });
    return found.ok ? ok(found.value.Products.Products) : found;
  };

const setPacksWith =
  (call: Call, accessToken: () => Answer<string>): MealStore['setPacks'] =>
  async (productId, packs) => {
    const bearer = await accessToken();
    if (!bearer.ok) return bearer;
    const form = await call('the form token', antiForgerySchema, '/webapi/AntiForgery');
    if (!form.ok) return form;
    // What the basket has is read back with `basket`, so nothing of this answer is relied on.
    const added = await call('the basket', z.unknown(), '/webapi/basket/AddToBasket', {
      headers: {
        'X-XSRF-TOKEN': form.value.Value,
        Authorization: `Bearer ${bearer.value}`,
        Referer: `${SITE}/`,
      },
      body: {
        ProductId: productId,
        quantity: packs,
        AffectPartialQuantity: false,
        disableQuantityValidation: false,
      },
    });
    if (added.ok) return ok({ kind: 'set' });
    const { error } = added;
    return error.kind === 'refused' && DECLINES.includes(error.status)
      ? ok({ kind: 'declined', status: error.status })
      : err(error);
  };

export const nemligMeals = (
  fetch: HttpFetch,
  session: string,
  renewed: (session: string) => void,
): MealStore => {
  const call = loggedInVisit(fetch, session, renewed);
  const accessToken = accessTokenOf(call);
  const ask = askWith(fetch, accessToken);
  return {
    ...recipesOf(ask),
    search: searchWith(ask, deliveryOf(call)),
    slots: (days) =>
      call(
        'the delivery times',
        slotsSchema,
        `/webapi/v2/Delivery/GetDeliveryDays?days=${days}&showForSubscriptions=false`,
      ),
    basket: async () => {
      const answer = await call('the basket', basketSchema, '/webapi/basket/GetBasket');
      if (!answer.ok) return answer;
      return answer.value.loggedIn ? ok(answer.value.basket) : err({ kind: 'login-ended' });
    },
    setPacks: setPacksWith(call, accessToken),
  };
};
