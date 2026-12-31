// ─── From an ingredient to a product (functional core) ────────────────────────
//
// A recipe says `450 g kyllingebryst, i tern`, a store sells `Kyllinge brystfilet, 500 g`. This reads the
// line, says what to search for, and chooses among what was found. What it is not sure of it leaves out:
// the user is told, and no wrong product is bought.

import {
  type Ingredient,
  type Packs,
  type Recipe,
  type StoreProduct,
  costOf,
  isIn,
} from './meals.js';
import type { PageRecipe } from './recipe-page.js';
import type { RecipeUrl } from './recipe-sites.js';

export type Amount = { readonly unit: 'g' | 'ml' | 'pieces'; readonly count: number };

/** A product as the search of the store gives it. */
export type Found = {
  readonly product: StoreProduct;
  /** What one pack has in it. Null: it does not say. */
  readonly holds: Amount | null;
  /** The store's name for the shelf it is on, such as `Pålæg i Skiver`. */
  readonly shelf: string;
};

/** How much is needed, as a cook counts. */
type Measure =
  | { readonly kind: 'amount'; readonly amount: Amount }
  /** Tins, bunches, bags: whatever the store sells as one. */
  | { readonly kind: 'packs'; readonly count: number }
  | { readonly kind: 'unsaid' };

export type NeededIngredient = {
  readonly name: string;
  /** The whole line in small letters: it says whether frozen or sliced is wanted. */
  readonly line: string;
  readonly measure: Measure;
  /** Salt, water and a spoon of spice: at home in every kitchen. */
  readonly basic: boolean;
  readonly leave: Ingredient['leave'];
};

// ─── Reading a line ───────────────────────────────────────────────────────────

const FRACTIONS: Readonly<Record<string, number>> = {
  '½': 0.5,
  '¼': 0.25,
  '¾': 0.75,
  '⅓': 1 / 3,
  '⅔': 2 / 3,
  '⅛': 0.125,
};

const grams =
  (each: number) =>
  (count: number): Measure => ({
    kind: 'amount',
    amount: { unit: 'g', count: count * each },
  });
const millilitres =
  (each: number) =>
  (count: number): Measure => ({
    kind: 'amount',
    amount: { unit: 'ml', count: count * each },
  });
const pieces = (count: number): Measure => ({ kind: 'amount', amount: { unit: 'pieces', count } });
const packs = (count: number): Measure => ({ kind: 'packs', count });
const SPOON = 'spoon';

const UNITS: readonly (readonly [RegExp, (count: number) => Measure, typeof SPOON?])[] = [
  [/^(?:g|gr|gram)$/, grams(1)],
  [/^(?:kg|kilo)$/, grams(1000)],
  [/^ml$/, millilitres(1)],
  [/^cl$/, millilitres(10)],
  [/^dl$/, millilitres(100)],
  [/^(?:l|liter)$/, millilitres(1000)],
  [/^(?:spsk|spiseske|spiseskeer|spiseskefulde)$/, millilitres(15), SPOON],
  [/^(?:tsk|teske|teskeer|teskefulde)$/, millilitres(5), SPOON],
  [/^(?:knsp|knivspids|nip|drys)$/, millilitres(1), SPOON],
  [/^(?:stk|styk|stykker?|hele?)$/, pieces],
  [/^fed$/, pieces],
  [/^(?:dåser?|ds|glas|pakker?|pk|poser?|brikker?|bægre?|bæger|flasker?|ruller?)$/, packs],
  [/^(?:bdt|bundt|bundter|potter?)$/, packs],
  // A bunch has several of these.
  [/^(?:håndfulde?|kviste?|stilke?|stængel|stængler)$/, (count) => packs(count / 4)],
  [/^skiver?$/, (count) => packs(count / 10)],
];

/** What says how it is cut or how it looks, and not what to buy. */
const HOW = new Set(
  'ca cirka evt eventuelt lidt nogle rigeligt stor store stort lille små mellemstor mellemstore mellemstort god gode godt frisk friske friskt finthakket finthakkede fintrevet fintrevne finthakkede grofthakket grofthakkede groft fint revet revne friskrevet friskkværnet friskhakket friskhakkede pillet pillede skrællet skrællede skyllet skyllede kogt kogte optøet optøede presset pressede knust knuste snittet snittede udbenet tynde tykke moden modne lunkent koldt kold varm økologisk økologiske usaltet skåret udstenede ekstra lækre skårne rensede renset afpudset afpudsede fintstrimlet fintstrimlede fintsnittet fintsnittede fintskåret fintskårne drænede drænet kogende løse neutral hel fintklippet fintklippede klippet klippede tørret tørrede hakket'.split(
    ' ',
  ),
);
const MEAT = /^(?:okse|grise|svine|kalve|lamme)kød$/;
const IN_CUBES = / i (?:\p{L}+ )?(?:tern|stykker)/u;
/** `hakkede tomater` are bought so, `hakkede løg` are not. */
const BOUGHT_CHOPPED = /^(?:tomat|flåede|okse|svin|gris|kalv|kylling|lam|kød|kalkun)/;

const NOTHING_TO_BUY =
  /^(?:\p{L}*vand(?: .*)?|salt|(?:sort )?peber|salt\/peber|peberkorn|is|isterninger|laurbærblade?|kanelst(?:ang|ænger)|stjerneanis|nelliker?|allehånde|enebær|sovsekulør)$/u;
const SPICES =
  /paprika|spidskommen|kommen|karry|kanel|gurkemeje|chiliflager|chilipulver|oregano|timian|basilikum|laurbær|muskat|koriander|cayenne|allehånde|kardemomme|nellike|ingefær|garam|masala|merian|estragon|rosmarin|salvie|hvidløgspulver|løgpulver|sennepsfrø|fennikelfrø|krydderi|peber(?!frugt|rod)|salt(?!e)|chili/;
/** A herb from the pot. `Friskkværnet` pepper is ground at home. */
const FRESHLY_CUT = /(?:^|[ ,(])frisk[et]?(?:$|[ ,)])/;
/** Without an amount these are herbs and vegetables, and no spice. */
const isFresh = (line: string): boolean =>
  FRESHLY_CUT.test(line) || /(?:rød|grøn)e? chili|potte|bundt/.test(line);

/** `1½`, `2,5`, `2-3` (the most), `1 1/2`. */
const readCount = (text: string): readonly [count: number | null, rest: string] => {
  const number = String.raw`(?:\d+\s+\d\/\d|\d+\/\d+|\d+(?:[.,]\d+)?\s*[½¼¾⅓⅔⅛]?|[½¼¾⅓⅔⅛])`;
  const match = new RegExp(`^(${number})(?:\\s*(?:-|–|til)\\s*(${number}))?(.*)$`, 's').exec(text);
  if (match === null) return [null, text];
  const [, first = '', last, rest = ''] = match;
  const value = (last ?? first)
    .replace(/[½¼¾⅓⅔⅛]/g, (sign) => ` ${FRACTIONS[sign] ?? 0}`)
    .trim()
    .split(/\s+/)
    .reduce((sum, part) => {
      const [above = '0', below = '1'] = part.replace(',', '.').split('/');
      return sum + Number(above) / Number(below);
    }, 0);
  return [value, rest];
};

const isHow = (word: string, next: string | undefined): boolean => {
  if (/^hakke(?:t|de)$/.test(word)) return !BOUGHT_CHOPPED.test(next ?? '');
  return HOW.has(word);
};

/** Any bottle will do, and only the user knows which. `Hakket svin` is meat. */
const ALCOHOL = /(?<!(?:^| |vild)s)vin$|^øl$|bourgogne|cognac|brandy|sherry|vermouth/;
const OPTIONAL = /^(?:evt\.?|eventuelt)\s+/;

/** What a line asks for: nothing when it is a heading, and several things when it lists them without amounts. */
export const readIngredients = (line: string): readonly NeededIngredient[] => {
  const text = line.toLowerCase().normalize('NFC').replace(/\s+/g, ' ').trim();
  if (text.endsWith(':')) return [];
  const optional = OPTIONAL.test(text);
  const plain = text.replace(OPTIONAL, '').replace(/^(?:ca\.?|cirka|lidt)\s+/, '');
  const [count] = readCount(plain);
  const parts = count === null ? plain.replace(/ gerne .*$/, '').split(/, | og /) : [plain];
  return parts.flatMap((part) => readOne(part, text, optional) ?? []);
};

const measureOf = (
  count: number | null,
  measured: (count: number) => Measure,
  line: string,
): Measure => {
  if (count === null) return { kind: 'unsaid' };
  // `1 svinemørbrad (ca. 400 g)`: the weight says more than the number.
  const [, weight, unit] = /\((?:ca\.? ?|à |a )?(\d+(?:,\d+)?) ?(k?g)\b/.exec(line) ?? [];
  return weight !== undefined && measured === pieces
    ? grams(unit === 'kg' ? 1000 : 1)(Number(weight.replace(',', '.')))
    : measured(count);
};

const readOne = (text: string, line: string, optional: boolean): NeededIngredient | null => {
  const [count, afterCount] = readCount(text);
  const said = afterCount
    .replace(
      /^\s*(?:saften|saft|skallen|skal|saft og skal)(?: og (?:skallen|skal|saft))? (?:fra|af) (?:\d+ |½ )?/,
      ' ',
    )
    // What stands beside: `(ca. 800 g)`, `, i tern`, `eller ris`, `til stegning`.
    .replace(/\([^)]*\)?/g, ' ')
    .split(/,| eller | \/ | til | samt | gerne | - /)[0]
    ?.replace(
      / (?:på dåse|fra dåse|i dåse|i alt|a ca.*|à ca.*|efter smag|uden .*|(?:skåret )?i (?:tern|skiver|stykker|ringe|både|strimler|kvarte|halve|små|store|tynde|tykke|grove|mindre|mundrette|buketter|stave|cm).*)$/,
      '',
    );
  let rest = (said ?? '')
    .split(' ')
    .map((word) => word.replace(/^[^\p{L}]+|[^\p{L}/-]+$/gu, ''))
    .filter((word) => word !== '');
  const drop = (): void => {
    while (rest[0] !== undefined && isHow(rest[0], rest[1])) rest = rest.slice(1);
    while (rest.length > 1 && HOW.has(rest.at(-1) ?? '')) rest = rest.slice(0, -1);
  };
  drop();
  const unit = UNITS.find(([spelling]) => spelling.test(rest[0] ?? ''));
  if (unit !== undefined) {
    rest = rest.slice(1);
    drop();
  }
  const bare = rest
    .filter((word, at) => at === rest.length - 1 || !isHow(word, rest[at + 1]))
    .join(' ');
  if (bare === '') return null;
  // Minced is what a store shows first when only the animal is named.
  const name = MEAT.test(bare) && IN_CUBES.test(line) ? `${bare} i tern` : bare;
  const [, measured = pieces, spoon] = unit ?? [];
  const isSpice = SPICES.test(name) && (spoon === SPOON || (count === null && !isFresh(line)));
  return {
    name,
    line,
    measure: measureOf(count, measured, line),
    leave: ALCOHOL.test(name) ? 'your choice' : optional ? 'optional' : null,
    basic: NOTHING_TO_BUY.test(name) || isSpice,
  };
};

// ─── Choosing the product ─────────────────────────────────────────────────────

/** What the store calls it, where a recipe has another word. */
const STORE_WORDS: readonly (readonly [RegExp, string])[] = [
  [/svinemørbrad/g, 'mørbrad'],
  [/kyllingefilet(?:er)?/g, 'kyllingebryst'],
  [/svinekotelet/g, 'kotelet'],
  [/grisekotelet/g, 'kotelet'],
  [/svinekød/g, 'grisekød'],
  // Cuts for a stew. nemlig sells them as one.
  [/^(?:oksebov|oksetykkam|oksesmåkød|grydekød|gullaschkød|oksegrydekød)$/g, 'oksekød i tern'],
  [/fishsauce|fish sauce/g, 'fiskesauce'],
  [/coktail/g, 'cocktail'],
  [/sherrytomat/g, 'cherrytomat'],
  [/peberfrugtspesto/g, 'peberfrugtpesto'],
  [/kaffirblade?/g, 'kaffir limeblade'],
  [/inderfileter/g, 'inderfilet'],
  // The shapes are sold by their own name.
  [/^pasta$/g, 'penne'],
  [/bladselleri/g, 'blegselleri'],
  [/chilipeberfrugt|chilipebre|chilipeber/g, 'chili'],
  [/cremefraiche/g, 'creme fraiche'],
  [/tomatpure(?!é)/g, 'tomatpuré'],
  [/^(?:sød|minimælk|sødmælk|mælk)$/g, 'letmælk'],
  [/^fløde$/g, 'piskefløde'],
  [/^nachos$/g, 'tortilla chips'],
];
export const searchTextOf = ({ name }: Pick<NeededIngredient, 'name'>): string =>
  STORE_WORDS.reduce((text, [word, theirs]) => text.replace(word, theirs), name);

const ONE_WORD: Readonly<Record<string, string>> = {
  gulerødder: 'gulerod',
  rødder: 'rod',
  kartofler: 'kartoffel',
  nødder: 'nød',
};
const ENDING = '(?:erne|ene|ens|er|en|et|e|r|s|n)';

/** The word without its plural: `tomater` and `tomat`, `løgene` and `løg`. */
const stem = (word: string): string =>
  ONE_WORD[word] ?? (word.length > 3 ? word.replace(new RegExp(`${ENDING}$`), '') : word);

const wordsOf = (text: string): readonly string[] => text.toLowerCase().match(/\p{L}+/gu) ?? [];
/** What may follow the thing in one word and leave it the same thing. */
const SAME_THING = new RegExp(`^(?:${ENDING}|filet|fileter)?$`);

/** Where a word of the product is this thing, or -1. `Kyllinge bryst` is `kyllingebryst`, `hvidløg` is no `løg`. */
const placeOf = (words: readonly string[], thing: string): number => {
  const wanted = stem(thing);
  const is = (word: string): boolean =>
    ONE_WORD[word] === wanted ||
    (word.startsWith(wanted) && SAME_THING.test(word.slice(wanted.length)));
  return words.findIndex((word, at) => is(word) || is(`${word}${words[at + 1] ?? ' '}`));
};

/** Made into something else, or not fresh. Bought only when the recipe says the same word. */
const PREPARED =
  / m\. | med | og |\p{L}{3,}\/\p{L}{3,}|leverpostej|pølse|crispy|paneret|gourmetsalt|dressing| i olie|sauce|suppe|salat|pesto| i skiver| i tern|snack|revet|revne|hakke[td]|frost|pulver|sylte|tørre[td]|steg[te]|rist|marine|marinade|tilsat vand|juice|mix|pålæg|stuvet|sticks|chips|smøreost|skiveost|burgerost|færdig/gu;
/** Good enough when the recipe says nothing: they are mostly sold so. */
const FROZEN_IS_FINE = /ært|majs|bær|edamame/;
/** `280 g / 170 g`: in water, the second without it. */
const CANNED = /\d\s*g\s*\/\s*\d+\s*g/;
const FRESH = /champignon|svampe|asparges|gulerod|gulerødder|spinat/;

/** What is eaten or drunk as it is, and has the name of what a dish needs. */
const OTHER_SHELF = /pålæg|sodavand|saftevand|ready to heat|salater|slik|baby/i;

const COLOURS = [/^rød/, /^grøn/, /^gul(?!erod|erødder)/, /^hvid(?!løg)/, /^sort/, /^brun/];
/** `grønne linser` are not `røde linser`, and neither is what does not say. */
const isOtherColour = (name: string, asked: string): boolean =>
  COLOURS.some((colour) => {
    const has = (text: string): boolean => wordsOf(text).some((word) => colour.test(word));
    return has(asked) && !has(name);
  });

const isPlain = (
  { product: { name, size, spice }, shelf }: Found,
  needed: NeededIngredient,
): boolean => {
  const { line, name: thing } = needed;
  const asked = `${line} ${searchTextOf(needed)}`;
  if (CANNED.test(size) && FRESH.test(thing) && !line.includes('dåse')) return false;
  // A bunch or a handful is not a jar.
  if (spice && (needed.measure.kind === 'packs' || FRESHLY_CUT.test(line))) return false;
  if (OTHER_SHELF.test(shelf) || isOtherColour(name, searchTextOf(needed))) return false;
  const said = `${name} `.toLowerCase().replace(' m. salt', '').match(PREPARED) ?? [];
  const frozen =
    /frost/i.test(size) && !/frost|frosne|frossen/.test(line) && !FROZEN_IS_FINE.test(thing);
  return (
    !frozen &&
    !/tilsat vand|marinade| m\. /i.test(size) &&
    said.every((word) => asked.includes(word.trim()))
  );
};

/** What a cook means by one. In grams, for what is sold by weight. */
const WEIGHTS: readonly (readonly [RegExp, number])[] = [
  [/^skalotteløg/, 30],
  [/^hvidløg/, 5],
  [/^lasagneplade/, 20],
  [/^æg/, 60],
  [/^(?:rød)?løg/, 100],
  [/^forårsløg/, 15],
  [/^gulerod|^gulerødder/, 80],
  [/^kartoffel|^kartofler/, 100],
  [/peberfrugt/, 180],
  [/^cherrytomat/, 12],
  [/tomat/, 90],
  [/^porre/, 150],
  [/squash|aubergine/, 250],
  [/champignon/, 15],
  [/^chili/, 15],
  [/kyllingebryst|brystfilet/, 160],
  [/kyllingelår/, 250],
  [/kotelet/, 150],
  [/^pastinak|^persillerod/, 120],
  [/blomkål|broccoli|spidskål/, 500],
  [/mørbrad/, 500],
  [/^limeblad/, 1],
  [/^naan/, 130],
  [/^tortilla/, 45],
];
/** In grams for a decilitre. What is not here weighs as water. */
const DENSITIES: readonly (readonly [RegExp, number])[] = [
  [/ris$|^ris/, 85],
  [/linse/, 80],
  [/pasta|penne|fusilli|makaroni/, 40],
  [/mel$/, 60],
  [/ost$|parmesan|mozzarella|cheddar/, 40],
  [/ært|majs/, 65],
  [/bulgur|couscous|quinoa/, 80],
  [/spinat|rucola/, 10],
];
const CLOVES = 10;
const STOCK = /fond$|bouillon$/;
const HERBS = /persille|purløg|^dild|koriander|basilikum|mynte|timian|rosmarin|estragon/;

const lookUp = (table: readonly (readonly [RegExp, number])[], name: string): number | null => {
  const words = name.split(' ');
  return table.find(([thing]) => words.some((word) => thing.test(word)))?.[1] ?? null;
};

/** The same amount in the unit of the pack, or null when that cannot be told. */
const inUnit = (name: string, { unit, count }: Amount, wanted: Amount['unit']): number | null => {
  if (unit === wanted) return count;
  if (wanted === 'pieces') {
    if (/hvidløg/.test(name) && unit === 'g') return count / 50;
    const each = lookUp(WEIGHTS, name);
    return each === null ? null : count / each;
  }
  if (unit === 'pieces') {
    const each = lookUp(WEIGHTS, name);
    return each === null ? null : count * each;
  }
  const perMl = (lookUp(DENSITIES, name) ?? 100) / 100;
  return unit === 'ml' ? count * perMl : count / perMl;
};

/** A dish does not need the last tenth: 440 g is one pack of 400. */
const ENOUGH = 0.1;
/** More of one thing than a dinner needs is a misreading, however it is counted. */
const MOST_PACKS = 12;

/** How many packs are needed, or null when that cannot be told. */
const packsNeeded = (
  needed: NeededIngredient,
  holds: Amount | null,
  scale: number,
): number | null => {
  const count = packsCounted(needed, holds, scale);
  return count === null || count > MOST_PACKS ? null : count;
};

const packsCounted = (
  { name, measure }: NeededIngredient,
  holds: Amount | null,
  scale: number,
): number | null => {
  if (measure.kind === 'unsaid') return 1;
  if (measure.kind === 'packs') return Math.max(1, Math.ceil(measure.count * scale - ENOUGH));
  const need = { ...measure.amount, count: measure.amount.count * scale };
  if (holds === null) return null;
  // `2 dl purløg` is one plant.
  if (HERBS.test(name) && need.unit !== 'pieces') return 1;
  // Stock is sold by weight as cubes and paste: one box makes more than a dish needs.
  if (STOCK.test(name) && need.unit === 'ml' && holds.unit === 'g') return 1;
  // Garlic is counted in cloves and sold in bulbs.
  const inPack =
    /^hvidløg$/.test(name) && need.unit === 'pieces' && holds.unit === 'pieces'
      ? need.count / CLOVES
      : inUnit(name, need, holds.unit);
  // One of something whose weight is not known is a pack of it.
  if (inPack === null)
    return need.unit === 'pieces' && measure.amount.count <= 1 ? Math.ceil(need.count) : null;
  return Math.max(1, Math.ceil(inPack / holds.count - ENOUGH));
};

/** Eight small packs are no bargain for saving a few kroner. */
const PER_PACK = 300;
const effort = (packs: Packs): number => costOf(packs) + packs.packs * PER_PACK;

/** How far into its name a product may say what it is: `Mørk chokolade`, not `Riskiks, mørk chokolade`. */
const EARLY = 3;

/**
 * The products for an ingredient, the best first; none when it is not sure. Of those that are the thing itself,
 * with the most of what the recipe says about it, the lowest cost for the whole amount wins, counting `PER_PACK`
 * extra for every pack.
 */
export const choicesFor = (
  needed: NeededIngredient,
  found: readonly Found[],
  scale: number,
): readonly Packs[] => {
  // In `bønner i chilisauce` the thing is the beans.
  const [before = ''] = searchTextOf(needed).split(/ (?:i|med|fra|af) /);
  const words = wordsOf(before);
  const thing = words.at(-1) ?? '';
  const details = [
    ...words.slice(0, -1),
    ...(searchTextOf(needed).endsWith(' i tern') ? ['tern'] : []),
  ];
  const fitting = found.flatMap((hit) => {
    const said = wordsOf(hit.product.name);
    const place = thing === '' ? -1 : placeOf(said, thing);
    if (!hit.product.available || place < 0 || place >= EARLY || !isPlain(hit, needed)) return [];
    return [{ ...hit, missing: details.filter((word) => placeOf(said, word) < 0).length }];
  });
  const least = Math.min(...fitting.map(({ missing }) => missing));
  return fitting
    .filter(({ missing }) => missing === least)
    .flatMap(({ product, holds }) => {
      const count = packsNeeded(needed, holds, scale);
      return count === null ? [] : [{ product, packs: count }];
    })
    .sort((x, y) => effort(x) - effort(y));
};

/** One entry for what a recipe names twice, such as butter for the pan and for the sauce. */
const mergeNeeded = (all: readonly NeededIngredient[]): readonly NeededIngredient[] =>
  [...Map.groupBy(all, (one) => `${searchTextOf(one)}|${one.leave}`).values()].flatMap((same) => {
    const [first, ...others] = same;
    return first === undefined ? [] : [others.reduce(joined, first)];
  });

const joined = (a: NeededIngredient, b: NeededIngredient): NeededIngredient => ({
  ...a,
  line: `${a.line} + ${b.line}`,
  basic: a.basic && b.basic,
  measure: sumOf(a.name, a.measure, b.measure),
});

/** When they cannot be added up: the one counted in packs, or else the first. */
const sumOf = (name: string, a: Measure, b: Measure): Measure => {
  if (a.kind === 'unsaid') return b;
  if (b.kind === 'unsaid') return a;
  if (a.kind === 'packs' && b.kind === 'packs') return packs(a.count + b.count);
  if (a.kind === 'packs' || b.kind === 'packs') return a.kind === 'packs' ? a : b;
  const more = inUnit(name, b.amount, a.amount.unit);
  return more === null
    ? a
    : { kind: 'amount', amount: { ...a.amount, count: a.amount.count + more } };
};

const ingredientOf = (
  needed: NeededIngredient,
  found: readonly Found[],
  scale: number,
): Ingredient => ({
  name: needed.name,
  basic: needed.basic,
  leave: needed.leave,
  choices: choicesFor(needed, found, scale),
});

/** What a page that does not say for how many it is, is taken to be for. */
const USUAL_PEOPLE = 4;

/** What a recipe on a page needs, each thing once. */
export const neededFor = ({ ingredients }: Pick<PageRecipe, 'ingredients'>) =>
  mergeNeeded(ingredients.flatMap(readIngredients));

/** What to search the store for: what is at home only when the user asks to buy it. */
export const searchesFor = (
  page: Pick<PageRecipe, 'ingredients'>,
  buyAlso: readonly string[],
): readonly string[] => [
  ...new Set(
    neededFor(page)
      .filter((needed) => !needed.basic || isIn(buyAlso, needed))
      .map(searchTextOf),
  ),
];

/** The recipe of a page for so many portions, with what the store gave for each of `searchesFor`. */
export const recipeOfPage = (
  url: RecipeUrl,
  page: PageRecipe,
  portions: number,
  found: ReadonlyMap<string, readonly Found[]>,
): Recipe => ({
  id: url,
  title: page.title,
  url,
  portions,
  minutes: page.minutes,
  written: page.ingredients,
  ingredients: neededFor(page).map((needed) =>
    ingredientOf(
      needed,
      found.get(searchTextOf(needed)) ?? [],
      portions / (page.people ?? USUAL_PEOPLE),
    ),
  ),
});
