// ─── nemlig.com's recipes, delivery times and basket (functional core) ────────
//
// The answers the website gets, as JSON. There is no public API: the shapes were seen on 31 December 2026
// (ADR 0030) and can change any day, so what does not fit is an error.

import { z } from 'zod';
import { kronerSchema, localDaySchema } from './groceries.js';
import type { Basket, DeliverySlot, Dish, Ingredient, Packs, Recipe } from './meals.js';

const NEMLIG_BASKET = 'https://www.nemlig.com/kurv';
const RECIPE_PAGE = 'https://www.nemlig.com/maaltider/opskrift/';

/** What is put into an address: nemlig's own spelling of a recipe, and nothing else. */
export const RECIPE_ID = /^[a-z0-9-]+$/;

const tagSchema = z.object({ path: z.string() });

export const dishesSchema = z.object({
  requestedCategory: z.object({
    recipes: z.array(
      z
        .object({
          id: z.string().regex(RECIPE_ID),
          title: z.string(),
          generalFilters: z.array(tagSchema).nullish(),
          highlightedFilters: z.array(tagSchema).nullish(),
        })
        .transform(
          ({ id, title, generalFilters, highlightedFilters }): Dish => ({
            id,
            title,
            popular: [...(generalFilters ?? []), ...(highlightedFilters ?? [])].some(
              ({ path }) => path === 'populaer',
            ),
          }),
        ),
    ),
  }),
});

/** nemlig writes it into the name: `Rødløg øko.` */
const isOrganic = (name: string): boolean => /(?:^|\s)(?:øko|økologiske?)(?![a-zæøå])/i.test(name);
const ORGANIC_CERTIFICATES: readonly string[] = ['euOrganic', 'dkOrganic'];

/** The shelf of dried spices, as nemlig names it to its own statistics. */
const SPICES = 'Krydderier';

const packsSchema = z
  .object({
    quantity: z.number().int().positive(),
    product: z.object({
      id: z.string().min(1),
      title: z.string(),
      description: z.string().nullish(),
      /** In hundredths, unlike everywhere else at nemlig. */
      price: z.number().int().nonnegative(),
      certificates: z.array(z.object({ type: z.string() })).nullish(),
      availability: z.object({ type: z.string() }),
      tracking: z.object({ item_category3: z.string().nullish() }).nullish(),
    }),
  })
  .transform(
    ({ quantity, product }): Packs => ({
      packs: quantity,
      product: {
        id: product.id,
        name: product.title,
        size: product.description ?? '',
        hundredths: product.price,
        available: product.availability.type === 'Available',
        organic:
          isOrganic(product.title) ||
          (product.certificates ?? []).some(({ type }) => ORGANIC_CERTIFICATES.includes(type)),
        spice: product.tracking?.item_category3 === SPICES,
      },
    }),
  );

const ingredientSchema = z.object({
  ingredientTitle: z.string(),
  item: packsSchema.nullish(),
  alternatives: z.array(packsSchema).nullish(),
});

const ingredientsOf = (
  rows: readonly z.output<typeof ingredientSchema>[],
  basic: boolean,
): readonly Ingredient[] =>
  rows.map(({ ingredientTitle, item, alternatives }) => ({
    name: ingredientTitle.trim(),
    choices: [...(item ? [item] : []), ...(alternatives ?? [])],
    basic,
  }));

export const productsSchema = z.object({
  title: z.string(),
  servings: z.number().int().positive(),
  includedProducts: z.array(ingredientSchema),
  selfSuppliedProducts: z.array(ingredientSchema).nullish(),
});

export const detailsSchema = z.object({
  durationTotal: z.object({ from: z.number().int().positive().nullish() }).nullish(),
});

export const recipeOf = (
  id: string,
  products: z.output<typeof productsSchema>,
  details: z.output<typeof detailsSchema>,
): Recipe => ({
  id,
  title: products.title.trim(),
  url: `${RECIPE_PAGE}${id}`,
  portions: products.servings,
  minutes: details.durationTotal?.from ?? null,
  ingredients: [
    ...ingredientsOf(products.includedProducts, false),
    ...ingredientsOf(products.selfSuppliedProducts ?? [], true),
  ],
});

/** `Availability` of a time that can be chosen. The others are too late, full or closed. */
const FREE = 0;

export const slotsSchema = z
  .object({
    DayRangeHours: z.array(
      z.object({
        DayHours: z.array(
          z.object({
            Date: localDaySchema,
            StartHour: z.number().int(),
            EndHour: z.number().int(),
            DeliveryPrice: kronerSchema,
            Availability: z.number().int(),
            Deadline: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/),
          }),
        ),
      }),
    ),
  })
  .transform(({ DayRangeHours }): readonly DeliverySlot[] =>
    DayRangeHours.flatMap(({ DayHours }) => DayHours)
      .filter(({ Availability }) => Availability === FREE)
      .map((hour) => ({
        day: hour.Date,
        from: hour.StartHour,
        to: hour.EndHour,
        hundredths: hour.DeliveryPrice,
        orderBefore: hour.Deadline.slice(0, 16),
      })),
  );

const basketLineSchema = z.object({
  Id: z.union([z.string(), z.number()]).transform(String),
  Name: z.string().nullish(),
  Quantity: z.number(),
});

export const basketSchema = z
  .object({
    /** Only a basket of a login has one. A login that ended gives a stranger's basket, not a refusal. */
    Email: z.string().nullish(),
    Lines: z.array(basketLineSchema).nullish(),
    /** What the user put in as a whole recipe on the website. */
    Recipes: z.array(z.object({ RecipeLineItems: z.array(basketLineSchema).nullish() })).nullish(),
    TotalProductsPrice: kronerSchema,
    TotalPrice: kronerSchema,
    MinimumOrderTotal: kronerSchema,
  })
  .transform((answer): { readonly loggedIn: boolean; readonly basket: Basket } => ({
    loggedIn: Boolean(answer.Email),
    basket: {
      lines: [
        ...(answer.Lines ?? []),
        ...(answer.Recipes ?? []).flatMap(({ RecipeLineItems }) => RecipeLineItems ?? []),
      ]
        // A line that was taken out can stay with none.
        .filter(({ Quantity }) => Quantity > 0)
        .map(({ Id, Name, Quantity }) => ({ productId: Id, name: Name ?? '', packs: Quantity })),
      total: answer.TotalPrice,
      products: answer.TotalProductsPrice,
      minimum: answer.MinimumOrderTotal,
      url: NEMLIG_BASKET,
    },
  }));

/** What the product search wants to know about the site and the delivery. */
export const siteSchema = z.object({ CombinedProductsAndSitecoreTimestamp: z.string() });
export const deliveryZoneSchema = z.object({
  TimeslotUtc: z.string(),
  DeliveryZoneId: z.number().int(),
});

export const searchSchema = z.object({
  Products: z.object({
    Products: z.array(
      z
        .object({
          Id: z.union([z.string(), z.number()]).transform(String),
          Name: z.string(),
          Description: z.string().nullish(),
          Price: kronerSchema,
          Availability: z
            .object({ IsDeliveryAvailable: z.boolean(), IsAvailableInStock: z.boolean() })
            .nullish(),
        })
        .transform((hit) => ({
          id: hit.Id,
          name: hit.Name,
          size: hit.Description ?? '',
          hundredths: hit.Price,
          available:
            (hit.Availability?.IsDeliveryAvailable ?? true) &&
            (hit.Availability?.IsAvailableInStock ?? true),
          organic: isOrganic(hit.Name),
          spice: false,
        })),
    ),
  }),
});
