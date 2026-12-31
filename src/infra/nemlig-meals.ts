// ─── nemlig.com meals adapter ─────────────────────────────────────────────────
//
// Recipes, delivery times and the basket, with the login that also reads the orders (ADR 0030). It can
// change the basket and nothing else: there is no call here that orders, pays or chooses a time.

import type { z } from 'zod';
import { type StoreError, parseAnswer } from '../core/groceries.js';
import type { MealStore } from '../core/meals.js';
import {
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

export const nemligMeals = (
  fetch: HttpFetch,
  session: string,
  renewed: (session: string) => void,
): MealStore => {
  const call = loggedInVisit(fetch, session, renewed);
  /** Good for five minutes, which is longer than any command here takes. */
  let token: string | null = null;
  const accessToken = async (): Promise<Result<string, StoreError>> => {
    if (token !== null) return ok(token);
    const answer = await call('the access token', tokenSchema, '/webapi/Token');
    if (!answer.ok) return answer;
    token = answer.value.access_token;
    return ok(token);
  };

  /** What a search has to say about the site and the delivery: the same for a whole visit. */
  let known: Readonly<Record<string, string | number>> | null = null;
  const delivery = async (): Promise<
    Result<Readonly<Record<string, string | number>>, StoreError>
  > => {
    if (known !== null) return ok(known);
    const site = await call('the site', siteSchema, '/webapi/v2/AppSettings/Website');
    if (!site.ok) return site;
    const zone = await call('the basket', deliveryZoneSchema, '/webapi/basket/GetBasket');
    if (!zone.ok) return zone;
    known = {
      timestamp: site.value.CombinedProductsAndSitecoreTimestamp,
      timeslotUtc: zone.value.TimeslotUtc,
      deliveryZoneId: zone.value.DeliveryZoneId,
    };
    return ok(known);
  };

  const ask = async <S extends z.ZodTypeAny>(
    what: string,
    schema: S,
    path: string,
    query: Readonly<Record<string, string | number>> = {},
  ): Promise<Result<z.output<S>, StoreError>> => {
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

  const own = (answer: Result<z.output<typeof basketSchema>, StoreError>) => {
    if (!answer.ok) return answer;
    return answer.value.loggedIn ? ok(answer.value.basket) : err({ kind: 'login-ended' } as const);
  };
  const basket = async () =>
    own(await call('the basket', basketSchema, '/webapi/basket/GetBasket'));

  return {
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
    search: async (text) => {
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
    },
    slots: (days) =>
      call(
        'the delivery times',
        slotsSchema,
        `/webapi/v2/Delivery/GetDeliveryDays?days=${days}&showForSubscriptions=false`,
      ),
    basket,
    setPacks: async (productId, packs) => {
      const bearer = await accessToken();
      if (!bearer.ok) return bearer;
      const form = await call('the form token', antiForgerySchema, '/webapi/AntiForgery');
      if (!form.ok) return form;
      return own(
        await call('the basket', basketSchema, '/webapi/basket/AddToBasket', {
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
        }),
      );
    },
  };
};
