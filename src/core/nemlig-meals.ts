// ─── nemlig.com's recipes, delivery times and basket (functional core) ────────
//
// The answers the website gets, as JSON. There is no public API: the shapes were seen on 31 December 2026
// (ADR 0030) and can change any day, so what does not fit is an error.

import { z } from 'zod';
import { kronerSchema, localDaySchema } from './groceries.js';
import type { Amount, Found } from './ingredients.js';
import type { Basket, DeliverySlot, Dish, Ingredient, Packs, Recipe } from './meals.js';

const NEMLIG_BASKET = 'https://www.nemlig.com/kurv';
export const RECIPE_PAGE = 'https://www.nemlig.com/maaltider/opskrift/';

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
const isSpices = (shelf: string | null | undefined): boolean =>
  /^Krydderier(?:,|$)/.test(shelf ?? '');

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
        spice: isSpices(product.tracking?.item_category3),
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
    leave: null,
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
  written: [...products.includedProducts, ...(products.selfSuppliedProducts ?? [])].map(
    ({ ingredientTitle }) => ingredientTitle.trim(),
  ),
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

/** A field that is gone is an error: as an empty basket it would be filled over what the user put in. */
export const basketSchema = z
  .object({
    /** Only a basket of a login has one. A login that ended gives a stranger's basket, not a refusal. */
    Email: z.string().nullish(),
    Lines: z.array(basketLineSchema).nullable(),
    /** What the user put in as a whole recipe on the website. */
    Recipes: z
      .array(z.object({ RecipeLineItems: z.array(basketLineSchema).nullable() }))
      .nullable(),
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

/** Answers to a change of the basket that are about the product, and not about the login or the service. */
export const DECLINES: readonly number[] = [400, 404, 409, 422];

/** What the product search wants to know about the site and the delivery. */
export const siteSchema = z.object({ CombinedProductsAndSitecoreTimestamp: z.string() });
export const deliveryZoneSchema = z.object({
  TimeslotUtc: z.string(),
  DeliveryZoneId: z.number().int(),
});

/** `kr/kg`, `kr/l`, `kr/stk`: what the price of one unit is for, and how many of ours are in it. */
const UNITS: readonly (readonly [RegExp, Amount['unit'], number])[] = [
  [/kg/i, 'g', 1000],
  [/\/\s*l/i, 'ml', 1000],
  [/stk/i, 'pieces', 1],
];

/** nemlig writes the size as free text, but it also gives the price of a pack and of a kilo. */
const holdsOf = (price: number, unitPrice: number, label: string): Amount | null => {
  const unit = UNITS.find(([spelling]) => spelling.test(label));
  if (unit === undefined || unitPrice <= 0 || price <= 0) return null;
  const [, name, size] = unit;
  const count = Math.round((price / unitPrice) * size);
  return count > 0 ? { unit: name, count } : null;
};

export const searchSchema = z.object({
  Products: z.object({
    Products: z.array(
      z
        .object({
          Id: z.union([z.string(), z.number()]).transform(String),
          Name: z.string(),
          Description: z.string().nullish(),
          Price: z.number().finite().nonnegative(),
          UnitPriceCalc: z.number().finite().nullish(),
          UnitPriceLabel: z.string().nullish(),
          ProductSubGroupName: z.string().nullish(),
          Availability: z
            .object({ IsDeliveryAvailable: z.boolean(), IsAvailableInStock: z.boolean() })
            .nullish(),
        })
        .transform(
          (hit): Found => ({
            product: {
              id: hit.Id,
              name: hit.Name,
              size: hit.Description ?? '',
              hundredths: Math.round(hit.Price * 100),
              available:
                (hit.Availability?.IsDeliveryAvailable ?? true) &&
                (hit.Availability?.IsAvailableInStock ?? true),
              organic: isOrganic(hit.Name),
              spice: isSpices(hit.ProductSubGroupName),
            },
            holds: holdsOf(hit.Price, hit.UnitPriceCalc ?? 0, hit.UnitPriceLabel ?? ''),
            shelf: hit.ProductSubGroupName ?? '',
          }),
        ),
    ),
  }),
});
