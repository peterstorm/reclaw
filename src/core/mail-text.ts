// ─── Mail text ────────────────────────────────────────────────────────────────
//
// Everything in an email is written by whoever sent it: body, subject, sender name. These
// functions turn it into text a person would see (`visibleText`, `htmlToVisibleText`) and into
// one line that is safe to send to Telegram (`safeLine`).

import {
  RAW_TEXT_ELEMENTS,
  VOID_ELEMENTS,
  decodeHtmlEntities,
  rawTextEnd,
  readTag,
} from './html.js';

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

function hidesContent(attributes: string): boolean {
  const style = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(attributes);
  const css = decodeHtmlEntities(style?.[1] ?? style?.[2] ?? style?.[3] ?? '');
  const names = attributes.replace(/"[^"]*"|'[^']*'/g, '');
  return HIDING_STYLE.test(css) || /(?:^|\s)hidden(?:\s|=|$)/i.test(names);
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
    } else if (!tag.closing && hidesContent(tag.attributes) && !VOID_ELEMENTS.has(tag.name)) {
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
