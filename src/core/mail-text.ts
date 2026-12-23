// ─── Mail text ────────────────────────────────────────────────────────────────
//
// Everything in an email is written by whoever sent it: body, subject, sender name. These
// functions turn it into text a person would see (`visibleText`, `htmlToVisibleText`) and into
// one line that is safe to send to Telegram (`safeLine`).

/** Characters that take no space on screen but hide or reorder text: zero-width, bidi, controls. */
const INVISIBLE = /\p{Cf}|\u034f|(?![\n\t])\p{Cc}/gu;

/** Plain text as a reader sees it: no invisible characters, tidy spaces, at most one blank line. */
export function visibleText(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(INVISIBLE, '')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Visible text as one line. */
export function visibleLine(raw: string): string {
  return visibleText(raw).replace(/\s+/g, ' ');
}

// ─── HTML ─────────────────────────────────────────────────────────────────────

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
  eacute: 'é',
  ouml: 'ö',
  Ouml: 'Ö',
  auml: 'ä',
  Auml: 'Ä',
  uuml: 'ü',
  Uuml: 'Ü',
  euro: '€',
  pound: '£',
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
function decodeHtmlEntities(text: string): string {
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
const RAW_TEXT_ELEMENTS = new Set(['script', 'style', 'title', 'template', 'textarea']);
const VOID_ELEMENTS = new Set(['br', 'hr', 'img', 'input', 'link', 'meta', 'area', 'col', 'wbr']);
const LINE_ELEMENTS = new Set(
  'address article blockquote br div footer h1 h2 h3 h4 h5 h6 header hr li ol p pre section table tr ul'.split(
    ' ',
  ),
);
/** Opening one of these ends an open `<p>` whose end tag was left out. Not tables: old mails keep those inside. */
const ENDS_PARAGRAPH = new Set(
  [...LINE_ELEMENTS].filter((name) => !['br', 'table', 'tr'].includes(name)),
);
const HIDING_STYLE = /display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?!\.?\d*[1-9])/i;

type Tag = Readonly<{ name: string; closing: boolean; hides: boolean; end: number }>;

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

function hidesContent(attributes: string): boolean {
  const style = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(attributes);
  const css = decodeHtmlEntities(style?.[1] ?? style?.[2] ?? style?.[3] ?? '');
  const names = attributes.replace(/"[^"]*"|'[^']*'/g, '');
  return HIDING_STYLE.test(css) || /(?:^|\s)hidden(?:\s|=|$)/i.test(names);
}

/** The tag starting at `start`; `text` when the `<` starts none; `unterminated` when it never ends. */
function readTag(html: string, start: number): Tag | 'text' | 'unterminated' {
  if (!/^<[/!?a-z]/i.test(html.slice(start, start + 2))) return 'text';
  if (html.startsWith('<!--', start)) {
    const close = html.indexOf('-->', start + 4);
    if (close === -1) return 'unterminated';
    return { name: '!--', closing: false, hides: false, end: close + 3 };
  }
  const end = tagEnd(html, start + 1);
  if (end === -1) return 'unterminated';
  const [, slash, name = '', attributes = ''] =
    /^<(\/?)([^\s/>]*)([\s\S]*)$/.exec(html.slice(start, end)) ?? [];
  const closing = slash === '/';
  return {
    name: name.toLowerCase(),
    closing,
    hides: !closing && hidesContent(attributes),
    end: end + 1,
  };
}

/** Where the content of a raw-text element ends: its closing tag, or the end of the document. */
function rawTextEnd(html: string, name: string, from: number): number {
  const close = new RegExp(`</${name}`, 'gi');
  close.lastIndex = from;
  return close.exec(html)?.index ?? html.length;
}

/**
 * The text an HTML mail shows. Links keep their words and lose their address. Content hidden with
 * `hidden`, `display:none`, `visibility:hidden` or `opacity:0` is dropped; white-on-white text and
 * the like is not detected. One pass, linear in the length of the HTML whatever it contains.
 */
export function htmlToVisibleText(html: string): string {
  const out: string[] = [];
  let hidden: { readonly name: string; depth: number } | null = null;
  let position = 0;

  while (position < html.length) {
    const next = html.indexOf('<', position);
    const textEnd = next === -1 ? html.length : next;
    if (hidden === null) out.push(html.slice(position, textEnd).replace(/\s+/g, ' '));
    if (next === -1) break;

    const tag = readTag(html, next);
    if (tag === 'unterminated') break;
    if (tag === 'text') {
      if (hidden === null) out.push('<');
      position = next + 1;
      continue;
    }
    position = tag.end;
    if (hidden?.name === 'p' && !tag.closing && ENDS_PARAGRAPH.has(tag.name)) hidden = null;

    if (!tag.closing && RAW_TEXT_ELEMENTS.has(tag.name)) {
      position = rawTextEnd(html, tag.name, position);
    } else if (hidden !== null) {
      if (tag.name === hidden.name) hidden.depth += tag.closing ? -1 : 1;
      if (hidden.depth === 0) hidden = null;
    } else if (tag.hides && !VOID_ELEMENTS.has(tag.name)) {
      hidden = { name: tag.name, depth: 1 };
    } else if (LINE_ELEMENTS.has(tag.name)) {
      out.push('\n');
    } else if (tag.name === 'td' || tag.name === 'th') {
      out.push(' ');
    }
  }
  return visibleText(decodeHtmlEntities(out.join('')));
}

// ─── Telegram-safe lines ──────────────────────────────────────────────────────

const URL_WITH_SCHEME = /\p{L}[\p{L}\d+.-]*:\/\/\S*|\b(?:mailto|tel|tg|javascript|data):\S+/giu;
const EMAIL_OR_HOST = /[\p{L}\d._%+-]+@[\p{L}\d.-]+|[\p{L}\d-]+(?:\.[\p{L}\d-]+)+/gu;

const MAX_LINE_INPUT_CHARS = 2_000;

/** Telegram turns `evil.com` into a link by itself. A space after each dot stops that. */
function defuseHost(token: string): string {
  if (token.includes('@') || !/\.\p{L}/u.test(token)) return token;
  return token.replace(/\./g, '. ');
}

/**
 * Attacker-written text as one line with nothing to tap except an email address: no links, no
 * @mentions, no line breaks that could imitate a line the code wrote.
 */
export function safeLine(raw: string, maxLength: number): string {
  // Bounded first: the patterns below are not linear, and the sender chooses the length.
  const line = visibleLine(raw.slice(0, MAX_LINE_INPUT_CHARS))
    .replace(URL_WITH_SCHEME, '[link]')
    .replace(EMAIL_OR_HOST, defuseHost)
    .replace(/(?<![\p{L}\d_])([@/#])(?=[\p{L}_])/gu, '$1 ')
    .trim();
  return cut(line, maxLength);
}

/** At most `maxLength` UTF-16 units, never half a character. */
export function cut(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength - 1).replace(/[\ud800-\udbff]$/, '')}…`;
}
