// ─── The food plan note (functional core) ─────────────────────────────────────
//
// For how many the household cooks, what it does not eat and what it has at home: a note in the private vault, as the
// watchlist is.

import { match } from 'ts-pattern';
import { type Result, err, ok } from './types.js';

/** Where the note is in the vault. */
export const FOOD_PLAN_NOTE = 'personal/recipes/food-plan.md';

export type FoodPlanSettings = {
  /** Portions for one dinner. */
  readonly people: number;
  /** A dish with one of these words in its name or its ingredients is not suggested. */
  readonly notForUs: readonly string[];
  /** An ingredient with a word that ends in one of these is not bought: `olie` is also sunflower oil. */
  readonly atHome: readonly string[];
  readonly organicFirst: boolean;
};

const SECTIONS = {
  people: 'People',
  notForUs: 'Not for us',
  atHome: 'At home',
  preferences: 'Preferences',
} as const;
type Section = keyof typeof SECTIONS;
const ORGANIC_FIRST = 'organic first';
/** Twice as many portions are bought for a weekend, and the store sells a recipe for 2 to 32. */
const MOST_PEOPLE = 16;

export type FoodPlanError =
  | { readonly kind: 'missing' }
  | { readonly kind: 'no-people' }
  | {
      readonly kind: 'unreadable';
      readonly problems: readonly { readonly line: number; readonly expected: string }[];
    };

/** What the user has to mend. */
export const describeFoodPlanError = (error: FoodPlanError): string =>
  match(error)
    .with({ kind: 'missing' }, () => `the vault has no note ${FOOD_PLAN_NOTE}`)
    .with({ kind: 'no-people' }, () => `${FOOD_PLAN_NOTE}: "## People" needs a line such as "- 4"`)
    .with(
      { kind: 'unreadable' },
      ({ problems }) =>
        `${FOOD_PLAN_NOTE}: ${problems.map((p) => `line ${p.line}: expected ${p.expected}`).join('; ')}`,
    )
    .exhaustive();

const spelled = (text: string): string => text.trim().toLowerCase();

const sectionOf = (title: string): Section | null =>
  (Object.keys(SECTIONS) as Section[]).find((key) => spelled(SECTIONS[key]) === spelled(title)) ??
  null;

/**
 * Read the note. What stands before the first `##` is its own text. Anything else that does not fit is an
 * error with its line: an allergy that is silently skipped would end up in the basket.
 */
export const parseFoodPlanNote = (markdown: string): Result<FoodPlanSettings, FoodPlanError> => {
  const problems: { line: number; expected: string }[] = [];
  const notForUs: string[] = [];
  const atHome: string[] = [];
  let people: number | null = null;
  let organicFirst = false;
  let section: Section | null = null;
  for (const [index, text] of markdown.split(/\r?\n/).entries()) {
    const wrong = (expected: string): void => {
      problems.push({ line: index + 1, expected });
    };
    const title = /^##\s+(.+)$/.exec(text)?.[1];
    if (title !== undefined) {
      section = sectionOf(title);
      if (section === null) wrong(`one of ${Object.values(SECTIONS).join(', ')}`);
      continue;
    }
    if (section === null || text.trim() === '') continue;
    const item = /^\s*[-*]\s+(\S.*)$/.exec(text)?.[1]?.trim();
    if (item === undefined) {
      wrong('a line that starts with "- "');
      continue;
    }
    match(section)
      .with('people', () => {
        const count = /^\d{1,2}$/.test(item) ? Number(item) : 0;
        if (count < 1 || count > MOST_PEOPLE || people !== null)
          wrong(`one number from 1 to ${MOST_PEOPLE}`);
        else people = count;
      })
      .with('notForUs', () => {
        notForUs.push(spelled(item));
      })
      .with('atHome', () => {
        atHome.push(spelled(item));
      })
      .with('preferences', () => {
        if (spelled(item) === ORGANIC_FIRST) organicFirst = true;
        else wrong(`"- ${ORGANIC_FIRST}"`);
      })
      .exhaustive();
  }
  if (problems.length > 0) return err({ kind: 'unreadable', problems });
  return people === null
    ? err({ kind: 'no-people' })
    : ok({ people, notForUs, atHome, organicFirst });
};
