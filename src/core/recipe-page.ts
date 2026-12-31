// ─── A recipe on a web page (functional core) ─────────────────────────────────
//
// Recipe sites mark their recipes for search engines, as JSON-LD or as microdata. Both are read here, and
// nothing else of the page.

import { z } from 'zod';
import {
  decodeHtmlEntities,
  rawTextEnd,
  readAttributes,
  readHtml,
  readTag,
  textOf,
} from './html.js';
import { type Result, err, ok } from './types.js';

export type PageRecipe = {
  readonly title: string;
  /** Null: the page does not say. */
  readonly people: number | null;
  readonly minutes: number | null;
  /** As written: `450 g kyllingebryst, i tern`. */
  readonly ingredients: readonly string[];
};

type Marked = {
  readonly tag: string;
  readonly attributes: ReadonlyMap<string, string>;
  readonly inner: string;
};

/** The tags of a page that pass, each with what stands before the next end tag of its name. */
const marked = (
  html: string,
  passes: (tag: string, attributes: ReadonlyMap<string, string>) => boolean,
): readonly Marked[] => {
  const found: Marked[] = [];
  let position = html.indexOf('<');
  while (position !== -1) {
    const tag = readTag(html, position);
    if (tag === 'unterminated') break;
    const next = tag === 'text' ? position + 1 : tag.end;
    if (tag !== 'text' && !tag.closing && tag.attributes !== '') {
      const attributes = readAttributes(tag.attributes);
      if (passes(tag.name, attributes))
        found.push({
          tag: tag.name,
          attributes,
          inner: html.slice(tag.end, rawTextEnd(html, tag.name, tag.end)),
        });
    }
    position = html.indexOf('<', next);
  }
  return found;
};

const oneLine = (text: string): string => decodeHtmlEntities(text).replace(/\s+/g, ' ').trim();

/** `PT1H20M` in minutes. */
const minutesOf = (duration: string | null | undefined): number | null => {
  const [, days, hours, minutes] =
    /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:\d+S)?)?$/.exec(duration?.trim() ?? '') ?? [];
  const total = Number(days ?? 0) * 1440 + Number(hours ?? 0) * 60 + Number(minutes ?? 0);
  return total > 0 ? total : null;
};
/** One of the times can be wrong: a site was seen to say 45 minutes of cooking in 20 minutes in all. */
const longest = (...durations: readonly (string | null | undefined)[]): number | null => {
  const minutes = durations.flatMap((duration) => minutesOf(duration) ?? []);
  return minutes.length === 0 ? null : Math.max(...minutes);
};

/** `4 personer`, `4-6 personer`, `4`. Not `ca. 34 stk.`, which are pieces. */
const peopleOf = (yields: string): number | null => {
  const count = /^\D*(\d{1,2})(?:\s*[-–]\s*\d{1,2})?\s*(?:pers|port|$)/i.exec(yields.trim())?.[1];
  return count === undefined || Number(count) === 0 ? null : Number(count);
};

// ─── JSON-LD ──────────────────────────────────────────────────────────────────

const textsSchema = z
  .union([z.string(), z.number(), z.array(z.union([z.string(), z.number()]))])
  .transform((value) => (Array.isArray(value) ? value : [value]).map(String));

const recipeSchema = z.object({
  '@type': textsSchema.refine((types) => types.includes('Recipe')),
  name: z.string().min(1),
  recipeYield: textsSchema.nullish(),
  totalTime: z.string().nullish(),
  cookTime: z.string().nullish(),
  recipeIngredient: z.array(z.string()).min(1),
});

const jsonOrNull = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    // unread-failure: a broken block is not the recipe, and a page without one is an error below
    return null;
  }
};

const graphSchema = z.object({ '@graph': z.array(z.unknown()) });
const nodesOf = (document: unknown): readonly unknown[] => {
  if (Array.isArray(document)) return document.flatMap(nodesOf);
  const graph = graphSchema.safeParse(document);
  // unread-failure: a block without a graph is itself the node
  return graph.success ? graph.data['@graph'] : [document];
};

const fromJsonLd = (html: string): PageRecipe | null => {
  const blocks = marked(
    html,
    (tag, attributes) => tag === 'script' && attributes.get('type') === 'application/ld+json',
  );
  for (const node of blocks.flatMap(({ inner }) => nodesOf(jsonOrNull(inner)))) {
    const recipe = recipeSchema.safeParse(node);
    // unread-failure: most nodes describe something else, and a page without a recipe is an error below
    if (!recipe.success) continue;
    const { name, recipeYield, totalTime, cookTime, recipeIngredient } = recipe.data;
    return {
      title: oneLine(name),
      people: (recipeYield ?? []).flatMap((text) => peopleOf(text) ?? [])[0] ?? null,
      minutes: longest(totalTime, cookTime),
      ingredients: recipeIngredient.map(oneLine).filter((line) => line !== ''),
    };
  }
  return null;
};

// ─── Microdata ────────────────────────────────────────────────────────────────

const fromMicrodata = (html: string): PageRecipe | null => {
  const properties = marked(html, (_, attributes) => attributes.has('itemprop'));
  const all = (name: string): readonly string[] =>
    properties
      .filter(({ attributes }) => attributes.get('itemprop')?.split(/\s+/).includes(name))
      .map(({ attributes, inner }) =>
        oneLine(attributes.get('content') ?? attributes.get('datetime') ?? textOf(readHtml(inner))),
      )
      .filter((text) => text !== '');
  const ingredients = all('recipeIngredient');
  // `name` is also what an author and a commenter have.
  const title = all('headline')[0];
  if (ingredients.length === 0 || title === undefined) return null;
  return {
    title,
    people: all('recipeYield').flatMap((text) => peopleOf(text) ?? [])[0] ?? null,
    minutes: longest(all('totalTime')[0], all('cookTime')[0]),
    ingredients,
  };
};

const MOST_TITLE = 60;
const MOST_INGREDIENTS = 60;
const MOST_LINE = 200;

/**
 * `Paprikagryde – en klassisk mørbradgryde` is a `Paprikagryde`. It goes into a chat message, so only letters, digits
 * and `,'&-` are kept: without `.` and `/` there is no address in it.
 */
const shortTitle = (title: string): string =>
  (title.split(/ [-–|] |: /)[0] ?? '')
    .replace(/[^\p{L}\p{M}\p{N} ,'&-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MOST_TITLE)
    .trim();

export const parseRecipePage = (
  html: string,
): Result<PageRecipe, { readonly kind: 'no-recipe' }> => {
  const recipe = fromJsonLd(html) ?? fromMicrodata(html);
  if (recipe === null) return err({ kind: 'no-recipe' });
  const title = shortTitle(recipe.title);
  return title === ''
    ? err({ kind: 'no-recipe' })
    : ok({
        ...recipe,
        title,
        ingredients: recipe.ingredients
          .slice(0, MOST_INGREDIENTS)
          .map((line) => line.slice(0, MOST_LINE)),
      });
};

/** Where the links of a page go, each once, without what follows a `#` or `?`. */
export const linksOf = (html: string, page: string): readonly string[] => {
  const links = marked(html, (tag, attributes) => tag === 'a' && attributes.has('href')).flatMap(
    ({ attributes }) => {
      const link = attributes.get('href') ?? '';
      if (!URL.canParse(link, page)) return [];
      const { origin, pathname } = new URL(link, page);
      return [`${origin}${pathname}`];
    },
  );
  return [...new Set(links)];
};
