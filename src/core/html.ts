// ─── Reading HTML ─────────────────────────────────────────────────────────────
//
// Tags, entities and a small tree of a page: enough for mails and for a page a store shows, and
// no browser. Broken HTML never throws.

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  aelig: 'æ',
  AElig: 'Æ',
  oslash: 'ø',
  Oslash: 'Ø',
  aring: 'å',
  Aring: 'Å',
  aacute: 'á',
  eacute: 'é',
  ouml: 'ö',
  Ouml: 'Ö',
  auml: 'ä',
  Auml: 'Ä',
  uuml: 'ü',
  Uuml: 'Ü',
  euro: '€',
  pound: '£',
  minus: '−',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  laquo: '«',
  raquo: '»',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  bull: '•',
  middot: '·',
  copy: '©',
  reg: '®',
  deg: '°',
};

function codePointText(codePoint: number): string {
  return codePoint > 0 && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : '';
}

/** Decoded in one pass, so `&amp;lt;` becomes the text `&lt;` and never a tag. */
export function decodeHtmlEntities(text: string): string {
  return text.replace(
    /&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]{2,8}));/gi,
    (entity: string, hex?: string, decimal?: string, name?: string) => {
      if (hex !== undefined) return codePointText(Number.parseInt(hex, 16));
      if (decimal !== undefined) return codePointText(Number.parseInt(decimal, 10));
      return name !== undefined && Object.hasOwn(NAMED_ENTITIES, name)
        ? (NAMED_ENTITIES[name] ?? entity)
        : entity;
    },
  );
}

/** Elements whose content is code or metadata, not text on the page. */
export const RAW_TEXT_ELEMENTS = new Set(['script', 'style', 'title', 'template', 'textarea']);
export const VOID_ELEMENTS = new Set([
  'br',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'area',
  'col',
  'wbr',
]);

type Tag = Readonly<{ name: string; closing: boolean; attributes: string; end: number }>;

/** Index of the `>` that ends the tag at `start`, or -1. A quote opens only right after `=`. */
function tagEnd(html: string, start: number): number {
  let quote: string | null = null;
  let previous = '';
  for (let i = start; i < html.length; i++) {
    const char = html.charAt(i);
    if (quote !== null) {
      if (char === quote) quote = null;
    } else if (char === '>') {
      return i;
    } else if ((char === '"' || char === "'") && previous === '=') {
      quote = char;
    }
    if (char.trim() !== '') previous = char;
  }
  return -1;
}

/** The tag starting at `start`; `text` when the `<` starts none; `unterminated` when it never ends. */
export function readTag(html: string, start: number): Tag | 'text' | 'unterminated' {
  if (!/^<[/!?a-z]/i.test(html.slice(start, start + 2))) return 'text';
  if (html.startsWith('<!--', start)) {
    const close = html.indexOf('-->', start + 4);
    if (close === -1) return 'unterminated';
    return { name: '!--', closing: false, attributes: '', end: close + 3 };
  }
  const end = tagEnd(html, start + 1);
  if (end === -1) return 'unterminated';
  const [, slash, name = '', attributes = ''] =
    /^<(\/?)([^\s/>]*)([\s\S]*)$/.exec(html.slice(start, end)) ?? [];
  const closing = slash === '/';
  return {
    name: name.toLowerCase(),
    closing,
    attributes,
    end: end + 1,
  };
}

/** Where the content of a raw-text element ends: its closing tag, or the end of the document. */
export function rawTextEnd(html: string, name: string, from: number): number {
  const close = new RegExp(`</${name}`, 'gi');
  close.lastIndex = from;
  return close.exec(html)?.index ?? html.length;
}

// ─── A page as a tree ─────────────────────────────────────────────────────────

export type HtmlElement = {
  readonly name: string;
  readonly id: string | null;
  readonly classes: readonly string[];
  readonly children: readonly (HtmlElement | string)[];
};

/** The first of a name counts, as in a browser. */
function readAttributes(raw: string): ReadonlyMap<string, string> {
  const pairs = raw.matchAll(/([^\s=/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+)))?/g);
  return new Map(
    [...pairs]
      .map(([, name = '', ...values]): [string, string] => [
        name.toLowerCase(),
        decodeHtmlEntities(values.find((value) => value !== undefined) ?? ''),
      ])
      .reverse(),
  );
}

/** What an opening tag ends when its own end tag was left out, and the element it looks no further than. */
const ENDS_OPEN = new Map<string, readonly [ends: readonly string[], within: string]>([
  ['td', [['td', 'th'], 'tr']],
  ['th', [['td', 'th'], 'tr']],
  ['tr', [['tr'], 'table']],
]);

/** The page, without scripts, styles and comments. */
export function readHtml(html: string): HtmlElement {
  type Open = { readonly name: string; readonly children: (HtmlElement | string)[] };
  const root = { name: '#page', id: null, classes: [], children: [] };
  const open: Open[] = [root];
  const add = (child: HtmlElement | string) => open.at(-1)?.children.push(child);
  /** Ends the innermost open element of these names. A table keeps what is inside it apart. */
  const close = (names: readonly string[], within = 'table') => {
    const at = open.findLastIndex(({ name }) => names.includes(name));
    const limit = open.findLastIndex(({ name }) => name === within || name === 'table');
    if (at > 0 && at >= limit) open.length = at;
  };

  let position = 0;
  while (position < html.length) {
    const next = html.indexOf('<', position);
    if (next !== position) {
      add(decodeHtmlEntities(html.slice(position, next === -1 ? html.length : next)));
    }
    if (next === -1) break;
    const tag = readTag(html, next);
    if (tag === 'unterminated') break;
    if (tag === 'text') {
      add('<');
      position = next + 1;
      continue;
    }
    position = tag.end;
    if (/^[!?]/.test(tag.name)) continue;
    if (tag.closing) {
      close([tag.name]);
    } else if (RAW_TEXT_ELEMENTS.has(tag.name)) {
      position = rawTextEnd(html, tag.name, position);
    } else {
      const ended = ENDS_OPEN.get(tag.name);
      if (ended !== undefined) close(...ended);
      const attributes = readAttributes(tag.attributes);
      const element = {
        name: tag.name,
        id: attributes.get('id') ?? null,
        classes: (attributes.get('class') ?? '').split(/\s+/),
        children: [],
      };
      add(element);
      if (!VOID_ELEMENTS.has(tag.name)) open.push(element);
    }
  }
  return root;
}

/** Everything inside an element that passes, outermost first. Does not look inside one that did. */
export const findElements = (
  { children }: HtmlElement,
  passes: (element: HtmlElement) => boolean,
): readonly HtmlElement[] =>
  children.flatMap((child) => {
    if (typeof child === 'string') return [];
    return passes(child) ? [child] : findElements(child, passes);
  });

/** The words in an element, on one line. */
export const textOf = ({ children }: HtmlElement): string =>
  children
    .map((child) => (typeof child === 'string' ? child : textOf(child)))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
