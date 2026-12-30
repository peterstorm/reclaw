// ─── Spending categories (functional core) ────────────────────────────────────
//
// The bank names a payee and nothing more. Which category a payee belongs to is the user's to say, in
// a vault note with a heading per category and the payees under it. The shops a person uses are
// private, so the note is the only place that names them: this repository is public.

import { type Result, assertNever, err, ok } from './types.js';

/** Each category and its heading in the note. */
export const CATEGORY_TITLES = {
  groceries: 'Groceries in shops',
  delivered: 'Groceries delivered',
  'eating-out': 'Takeaway and cafés',
  housing: 'Housing',
  insurance: 'Insurance and memberships',
  loans: 'Loans',
  subscriptions: 'Subscriptions and phone',
  transport: 'Transport',
  home: 'Home and garden',
  children: 'Children',
  clothes: 'Clothes and sport',
  health: 'Health',
  leisure: 'Leisure and gifts',
  other: 'Other',
  savings: 'Savings',
} as const;

export type Category = keyof typeof CATEGORY_TITLES;

/** A shop trip, an order that arrives and a meal someone else made are three habits to change. */
export const FOOD: ReadonlySet<Category> = new Set(['groceries', 'delivered', 'eating-out']);

/** Bills that come by themselves: a new one or another amount is worth a look. */
export const BILLS: ReadonlySet<Category> = new Set([
  'housing',
  'insurance',
  'loans',
  'subscriptions',
]);

/** Where the note is in the vault. */
export const CATEGORY_NOTE = 'personal/finance/spending-categories.md';

type NoteProblem = { readonly line: number } & (
  | { readonly kind: 'unknown-category'; readonly title: string }
  | { readonly kind: 'not-a-payee' }
  | { readonly kind: 'two-categories'; readonly other: Category }
);

export type NoteError =
  | { readonly kind: 'missing' }
  | { readonly kind: 'unreadable'; readonly problems: readonly NoteProblem[] };

const describeProblem = (problem: NoteProblem): string => {
  switch (problem.kind) {
    case 'unknown-category':
      return `"${problem.title}" is not a category`;
    case 'not-a-payee':
      return 'expected "- payee"';
    case 'two-categories':
      return `this payee is also under "${CATEGORY_TITLES[problem.other]}"`;
    default:
      return assertNever(problem);
  }
};

/** What the user has to mend. */
export const describeNoteError = (error: NoteError): string =>
  error.kind === 'missing'
    ? `the vault has no note ${CATEGORY_NOTE}`
    : `${CATEGORY_NOTE}: ${error.problems.map((p) => `line ${p.line}: ${describeProblem(p)}`).join('; ')}`;

const DANISH_LETTERS: Readonly<Record<string, string>> = { æ: 'ae', ø: 'oe', å: 'aa' };

/** Only words and digits, so that `KOEBMAND`, `Købmand` and `købmand.dk` start alike. */
const words = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[æøå]/g, (letter) => DANISH_LETTERS[letter] ?? letter)
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

/**
 * Payee words to category, the longest first: `Shop Pharmacy` decides before `Shop`. Only
 * `parseCategoryNote` makes them, since `categorise` relies on that order and on the spelling.
 */
export type CategoryRules = readonly (readonly [words: string, category: Category])[] & {
  readonly __brand: 'CategoryRules';
};

const categoryOf = (title: string): Category | undefined =>
  (Object.keys(CATEGORY_TITLES) as Category[]).find(
    (category) => words(CATEGORY_TITLES[category]) === words(title),
  );

/**
 * Read the note: `## <category>`, then `- <payee>` lines. What stands before the first `##` is the
 * note's own text. Anything else is an error with its line, because a payee that is silently left
 * out would look like money that was not spent.
 */
export const parseCategoryNote = (markdown: string): Result<CategoryRules, NoteError> => {
  const rules = new Map<string, Category>();
  const problems: NoteProblem[] = [];
  /** Null: no category here, so the lines are not read. */
  let section: Category | null = null;
  for (const [index, text] of markdown.split(/\r?\n/).entries()) {
    const line = index + 1;
    const heading = /^##\s+(.+)$/.exec(text)?.[1]?.trim();
    if (heading !== undefined) {
      section = categoryOf(heading) ?? null;
      if (section === null) problems.push({ line, kind: 'unknown-category', title: heading });
      continue;
    }
    if (section === null || text.trim() === '') continue;
    const payee = words(/^\s*[-*]\s+(.+)$/.exec(text)?.[1] ?? '');
    const taken = rules.get(payee);
    if (payee === '') problems.push({ line, kind: 'not-a-payee' });
    else if (taken !== undefined && taken !== section)
      problems.push({ line, kind: 'two-categories', other: taken });
    else rules.set(payee, section);
  }
  if (problems.length > 0) return err({ kind: 'unreadable', problems });
  return ok([...rules].sort(([a], [b]) => b.length - a.length) as unknown as CategoryRules);
};

/** The category of a payee, by whole words anywhere in its name. Null: no line of the note fits. */
export const categorise = (payee: string, rules: CategoryRules): Category | null => {
  const name = ` ${words(payee)} `;
  return rules.find(([rule]) => name.includes(` ${rule} `))?.[1] ?? null;
};
