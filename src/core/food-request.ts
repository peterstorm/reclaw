// ─── What the user asks of the food plan (functional core) ────────────────────
//
// `/food`, and a reply to a food message such as `1 and B` or `2 without ris`. The reply is read against the
// message it answers, so nothing has to be kept in between. What is not one of these is for chat.

import { BURGERS, FOOD_MARKER } from './food-plan.js';
import { RECIPE_ID, RECIPE_PAGE } from './nemlig-meals.js';
import { SITES, parseRecipeUrl } from './recipe-sites.js';
import { type ReplyContext, type Result, err, ok } from './types.js';

export type DishOrder = { readonly id: string; readonly portions: number };

export type FoodRequest =
  | { readonly kind: 'plan' }
  | { readonly kind: 'basket' }
  /** What a dish needs and costs. Portions are null when the user names none. */
  | { readonly kind: 'price'; readonly id: string; readonly portions: number | null }
  | {
      readonly kind: 'fill';
      readonly dishes: readonly DishOrder[];
      readonly withBurgers: boolean;
      readonly buyAlso: readonly string[];
      readonly leaveOut: readonly string[];
      /** Whatever the note prefers: organic can be twice the price. */
      readonly notOrganic: boolean;
    };

/** The name of a dish by its address: at nemlig.com, or at a site that can be read. */
const dishAt = (address: string): string | null => {
  const own = address.startsWith(RECIPE_PAGE)
    ? (address.slice(RECIPE_PAGE.length).split(/[?#/]/)[0] ?? '')
    : null;
  if (own === null) return parseRecipeUrl(address);
  return RECIPE_ID.test(own) ? own : null;
};

// ─── A reply ──────────────────────────────────────────────────────────────────

/** The dishes a food message offers, by their sign. The other side of `offer` in `food-plan.ts`. */
export const offersIn = (message: string): ReadonlyMap<string, DishOrder> => {
  const offers = new Map<string, DishOrder>();
  if (!message.startsWith(FOOD_MARKER)) return offers;
  const lines = message.split('\n');
  for (const [at, line] of lines.entries()) {
    const [, sign, portions] = /^([1-9]|B)\. .* for (\d{1,2}) portions/.exec(line) ?? [];
    const id = dishAt((lines[at + 1] ?? '').trim());
    if (sign !== undefined && id !== null) offers.set(sign, { id, portions: Number(portions) });
  }
  return offers;
};

const SEPARATOR = /\s*(?:,|\+|&|\s(?:and|og)\s)\s*/;
const listed = (text: string): readonly string[] =>
  text
    .split(SEPARATOR)
    .map((part) => part.trim())
    .filter((part) => part !== '');

const NOT_ORGANIC = /[ ,]*(?:not|non|ikke|uden)[ -](?:organic|øko(?:logisk\p{L}*)?)(?!\p{L})/u;
const LEAVE_OUT = /^(?:without|uden)$/;
const WISH = /\s(without|uden|with|med)\s/;

/** The signs a text consists of, or null when anything else is in it. */
const signsOf = (text: string): readonly string[] | null => {
  const parts = text.split(/[\s,+&]+/).filter((part) => !/^(?:and|og|)$/.test(part));
  const signs = parts.map((part) =>
    /^(?:b|burgers?)$/.test(part) ? BURGERS : /^[1-9]$/.test(part) ? part : null,
  );
  return signs.length === 0 || signs.includes(null) ? null : signs.flatMap((sign) => sign ?? []);
};

/** Null: it is not a choice, and so for chat. An error is what to tell the user. */
export const parseChoice = (
  text: string,
  offers: ReadonlyMap<string, DishOrder>,
): Result<FoodRequest, string> | null => {
  if (offers.size === 0) return null;
  const said = text.toLowerCase().replace(/\s+/g, ' ');
  const [chosen = '', ...wishes] = said
    .replace(NOT_ORGANIC, '')
    .replace(/[.!\s]+$/, '')
    .trim()
    .split(WISH);
  const signs = signsOf(chosen);
  if (signs === null) return null;
  const unknown = signs.filter((sign) => !offers.has(sign));
  if (unknown.length > 0)
    return err(
      `That message offers ${[...offers.keys()].join(', ')}, and no ${unknown.join(', ')}.`,
    );
  const buyAlso: string[] = [];
  const leaveOut: string[] = [];
  for (const [at, word] of wishes.entries())
    if (at % 2 === 0)
      (LEAVE_OUT.test(word) ? leaveOut : buyAlso).push(...listed(wishes[at + 1] ?? ''));
  return ok({
    kind: 'fill',
    dishes: [...new Set(signs)].flatMap((sign) => offers.get(sign) ?? []),
    withBurgers: signs.includes(BURGERS),
    buyAlso,
    leaveOut,
    notOrganic: NOT_ORGANIC.test(said),
  });
};

/** What a reply to a food message chooses. Null: it is not such a reply. */
export const foodChoice = (
  text: string,
  reply: ReplyContext | undefined,
): Result<FoodRequest, string> | null =>
  reply?.kind === 'text' && reply.author === 'assistant'
    ? parseChoice(text, offersIn(reply.text))
    : null;

// ─── The command ──────────────────────────────────────────────────────────────

const FOOD_USAGE = [
  'Usage:',
  '/food — suggest dishes for the weekend',
  '/food <link to a recipe> [portions] — what it needs and costs at nemlig.com',
  '/food basket — what the basket has now',
  `Recipes can be read from nemlig.com, ${SITES.map(({ name }) => name).join(', ')}.`,
].join('\n');

export const parseFoodCommand = (text: string): Result<FoodRequest, string> => {
  const [, first, second, ...more] = text.trim().split(/\s+/);
  if (first === undefined) return ok({ kind: 'plan' });
  if (more.length > 0) return err(FOOD_USAGE);
  if (first.toLowerCase() === 'basket' && second === undefined) return ok({ kind: 'basket' });
  const id = dishAt(first);
  const portions = second === undefined ? null : /^[1-9]\d?$/.test(second) ? Number(second) : 0;
  return id === null || portions === 0 ? err(FOOD_USAGE) : ok({ kind: 'price', id, portions });
};
