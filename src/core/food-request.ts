// ─── What the user asks of the food plan (functional core) ────────────────────
//
// `/food`, and a reply to a food message such as `1, B and low` or `2 without ris`. The reply is read against the
// message it answers, so nothing has to be kept in between. What is not one of these is for chat.

import { BURGERS, FOOD_MARKER } from './food-plan.js';
import { type Extra, isCalled } from './meals.js';
import { RECIPE_ID, RECIPE_PAGE } from './nemlig-meals.js';
import { SITES, parseRecipeUrl } from './recipe-sites.js';
import { LOW, lowIn } from './running-low.js';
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
      /** What runs low and comes along. */
      readonly beside: readonly Extra[];
      readonly withBurgers: boolean;
      readonly buyAlso: readonly string[];
      readonly leaveOut: readonly string[];
      /** Whatever the note prefers: organic can be twice the price. */
      readonly notOrganic: boolean;
    };

/** The name of a dish by its address: at nemlig.com, or at a site that can be read. */
const dishAt = (address: string): string | null => {
  if (!address.startsWith(RECIPE_PAGE)) return parseRecipeUrl(address);
  const [own = ''] = address.slice(RECIPE_PAGE.length).split(/[?#/]/);
  return RECIPE_ID.test(own) ? own : null;
};

// ─── A reply ──────────────────────────────────────────────────────────────────

/** What a food message offers. */
export type Offers = {
  /** By their sign. */
  readonly dishes: ReadonlyMap<string, DishOrder>;
  readonly low: readonly Extra[];
};

/** The other side of `offer` in `food-plan.ts` and of `lowLines` in `running-low.ts`. */
export const offersIn = (message: string): Offers => {
  const dishes = new Map<string, DishOrder>();
  if (!message.startsWith(FOOD_MARKER)) return { dishes, low: [] };
  const lines = message.split('\n');
  for (const [at, line] of lines.entries()) {
    const [, sign, portions] = /^([1-9]|B)\. .* for (\d{1,2}) portions/.exec(line) ?? [];
    const id = dishAt((lines[at + 1] ?? '').trim());
    if (sign !== undefined && id !== null) dishes.set(sign, { id, portions: Number(portions) });
  }
  return { dishes, low: lowIn(message) };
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
    /^(?:b|burgers?)$/.test(part) ? BURGERS : /^(?:[1-9]|low)$/.test(part) ? part : null,
  );
  return signs.length === 0 || signs.includes(null) ? null : signs.flatMap((sign) => sign ?? []);
};

/** Null: it is not a choice, and so for chat. An error is what to tell the user. */
export const parseChoice = (
  text: string,
  { dishes, low }: Offers,
): Result<FoodRequest, string> | null => {
  const offered = [...dishes.keys(), ...(low.length === 0 ? [] : [LOW])];
  if (offered.length === 0) return null;
  const said = text.toLowerCase().replace(/\s+/g, ' ');
  const [chosen = '', ...wishes] = said
    .replace(NOT_ORGANIC, '')
    .replace(/[.!\s]+$/, '')
    .trim()
    .split(WISH);
  const named = signsOf(chosen);
  if (named === null) return null;
  const buyAlso: string[] = [];
  const leaveOut: string[] = [];
  for (const [at, word] of wishes.entries())
    if (at % 2 === 0)
      (LEAVE_OUT.test(word) ? leaveOut : buyAlso).push(...listed(wishes[at + 1] ?? ''));
  // `1 with low` is `1 and low`.
  const signs = buyAlso.includes(LOW) ? [...named, LOW] : named;
  const unknown = signs.filter((sign) => !offered.includes(sign));
  if (unknown.length > 0)
    return err(`That message offers ${offered.join(', ')}, and no ${unknown.join(', ')}.`);
  return ok({
    kind: 'fill',
    dishes: [...new Set(signs)].flatMap((sign) => dishes.get(sign) ?? []),
    // One thing can be asked for by its name: `1 with cola`.
    beside: signs.includes(LOW) ? low : low.filter((extra) => isCalled(buyAlso, extra)),
    withBurgers: signs.includes(BURGERS),
    buyAlso: buyAlso.filter((name) => name !== LOW),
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
