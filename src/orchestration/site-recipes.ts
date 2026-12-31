// Recipes of other sites: the page in, the products of the store out.

import type { Shelf } from '../core/food-plan.js';
import type { StoreError } from '../core/groceries.js';
import { type Found, recipeOfPage, searchesFor } from '../core/ingredients.js';
import type { MealError, MealStore, Recipe } from '../core/meals.js';
import { linksOf, parseRecipePage } from '../core/recipe-page.js';
import {
  type ReadPage,
  type RecipeUrl,
  SITES,
  type SiteName,
  dishesAmong,
  listingsOf,
  parseRecipeUrl,
} from '../core/recipe-sites.js';
import { type Result, err, ok } from '../core/types.js';

/** The store, which can then also open a recipe by the address of its page. Each thing is searched once a visit. */
export const withSites = (store: MealStore, readPage: ReadPage): MealStore => {
  const searched = new Map<string, readonly Found[]>();
  const search = async (text: string): Promise<Result<readonly Found[], StoreError>> => {
    const known = searched.get(text);
    if (known !== undefined) return ok(known);
    const found = await store.search(text);
    if (found.ok) searched.set(text, found.value);
    return found;
  };

  const open = async (
    url: RecipeUrl,
    portions: number,
    buyAlso: readonly string[],
  ): Promise<Result<Recipe, MealError>> => {
    const html = await readPage(url);
    if (!html.ok) return err({ kind: 'no-page', url, reason: html.error.reason });
    const page = parseRecipePage(html.value);
    if (!page.ok) return err({ kind: 'no-page', url, reason: 'there is no recipe on it' });
    for (const text of searchesFor(page.value, buyAlso)) {
      const found = await search(text);
      if (!found.ok) return found;
    }
    return ok(recipeOfPage(url, page.value, portions, searched));
  };

  return {
    ...store,
    search,
    recipe: (id, portions, buyAlso = []) => {
      const url = parseRecipeUrl(id);
      return url === null ? store.recipe(id, portions) : open(url, portions, buyAlso);
    },
  };
};

export type SiteDishes = {
  readonly shelves: readonly Shelf[];
  /** Sites that gave no dish: down, or built differently now. */
  readonly unread: readonly SiteName[];
};

/** What the sites list for a weekend. One that cannot be read never keeps the others out. */
export const readSiteDishes = async (readPage: ReadPage): Promise<SiteDishes> => {
  const shelves = await Promise.all(
    SITES.map(async (site) => {
      const links: string[] = [];
      for (const listing of listingsOf(site)) {
        const page = await readPage(listing);
        // A site none of whose pages could be read is also named in `unread`.
        if (page.ok) links.push(...linksOf(page.value, listing));
        else console.warn(`[food-plan] ${listing} not read: ${page.error.reason}`);
      }
      return { name: site.name, dishes: dishesAmong(links) };
    }),
  );
  return {
    shelves: shelves.filter(({ dishes }) => dishes.length > 0),
    unread: shelves.filter(({ dishes }) => dishes.length === 0).map(({ name }) => name),
  };
};
