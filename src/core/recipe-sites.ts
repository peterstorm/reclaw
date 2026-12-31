// ─── The recipe sites that can be read (functional core) ──────────────────────
//
// Which Danish recipe sites, where they list dishes, and which of those are as good on the second day. A
// site is here because its recipes were read by a program and its robots.txt allows it (ADR 0030).

import type { Dish } from './meals.js';
import type { Result } from './types.js';

type Site = {
  readonly name: string;
  readonly origin: string;
  /** Pages with links to dishes for the weekend. */
  readonly listings: readonly string[];
  readonly dish: RegExp;
};

export const SITES = [
  {
    name: 'Valdemarsro',
    origin: 'https://www.valdemarsro.dk',
    listings: ['/gryderetter/', '/simremad/'],
    dish: /^\/[a-z0-9-]+\/$/,
  },
  {
    name: 'Mummum',
    origin: 'https://mummum.dk',
    listings: [
      '/opskrifter/aftensmad/gryderetter/',
      '/opskrifter/aftensmad/retter-i-fad/',
      '/opskrifter/aftensmad/lasagne/',
    ],
    dish: /^\/[a-z0-9-]+\/$/,
  },
  {
    name: 'Arla',
    origin: 'https://www.arla.dk',
    listings: [
      '/opskrifter/inspiration/gryderetter/',
      '/opskrifter/inspiration/mad-i-fad/',
      '/opskrifter/inspiration/lasagne/',
    ],
    dish: /^\/opskrifter\/[a-z0-9-]+\/$/,
  },
  {
    name: 'Ullas Opskrifter',
    origin: 'https://ullasopskrifter.dk',
    listings: [
      '/kategori/hovedretter-oksekoed',
      '/kategori/hovedretter-fjerkrae',
      '/kategori/hovedretter-svinekoed',
    ],
    dish: /^\/opskrift\/[a-z0-9-]+$/,
  },
] as const satisfies readonly Site[];

export type SiteName = (typeof SITES)[number]['name'];

/** A page of one of the sites. No other address is ever fetched. */
export type SiteUrl = string & { readonly __site: true };
/** The page of a recipe on one of the sites. */
export type RecipeUrl = SiteUrl & { readonly __recipe: true };

/** The HTML of a page, or why it could not be read. */
export type ReadPage = (url: SiteUrl) => Promise<Result<string, { readonly reason: string }>>;

export const listingsOf = ({ origin, listings }: (typeof SITES)[number]): readonly SiteUrl[] =>
  listings.map((path) => `${origin}${path}` as SiteUrl);

/** Null: not a recipe of a site that can be read. */
export const parseRecipeUrl = (text: string): RecipeUrl | null => {
  if (!URL.canParse(text)) return null;
  const { origin, pathname } = new URL(text);
  const site = SITES.find(
    (known) => known.origin.replace('//www.', '//') === origin.replace('//www.', '//'),
  );
  if (site === undefined) return null;
  // A copied address often lacks the last slash.
  const path = [pathname, `${pathname}/`].find((candidate) => site.dish.test(candidate));
  return path === undefined ? null : (`${site.origin}${path}` as RecipeUrl);
};

/** Stews, bakes and the like, in the spelling of an address: `oe` or `o` for `ø`. */
const LASTS =
  /gryde|gullash|gullasch|karry|curry|korma|masala|butter-chicken|lasagne|lasagnette|suppe|chili-|ragu|bolognese|koe?d(?:sovs|sauce)|stroganoff|bourguignon|frikasse|dhal|dahl|braisere|millionb|i-fad|paprikasauce|coq-au-vin|labskovs|osso|marry-me|moussaka|shepards|poe?lseret|al-forno|cannelloni|ratatouille|risret|one-?pot/;
/** Eaten cold, not good when warmed up, or no dish. */
const DOES_NOT =
  /kold|agurke|fersken|gazpacho|laks|torsk|fisk|reje|hummer|bisque|muslinge|opskrifter$|gryderetter|supper$|broe?d$/;

const slugOf = (url: string): string => url.split('/').filter(Boolean).at(-1) ?? '';
export const lastsTwoDays = (url: RecipeUrl): boolean =>
  LASTS.test(slugOf(url)) && !DOES_NOT.test(slugOf(url));

/** The dishes behind these links that last a weekend. Their real title is on their own page. */
export const dishesAmong = (links: readonly string[]): readonly Dish[] =>
  [...new Set(links.flatMap((link) => parseRecipeUrl(link) ?? []))]
    .filter(lastsTwoDays)
    .map((url) => ({ id: url, title: slugOf(url).replaceAll('-', ' '), popular: false }));

/** Where the user keeps recipes in the vault. */
export const BOOKMARKS_NOTE = 'personal/recipes/MOC.md';
/** Those that can be read and last a weekend. */
export const bookmarkedDishes = (markdown: string): readonly Dish[] =>
  dishesAmong(
    [...markdown.matchAll(/\]\(\s*(https?:\/\/[^\s)]+)/g)].flatMap(([, url]) => url ?? []),
  );
