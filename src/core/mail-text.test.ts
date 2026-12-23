import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { cut, htmlToVisibleText, safeLine, visibleText } from './mail-text.js';

describe('htmlToVisibleText', () => {
  it('keeps the words, line structure and Danish letters', () => {
    const html =
      '<html><head><title>T</title><style>p{color:red}</style></head><body><p>K&aelig;re Peter</p><p>Vi&nbsp;kommer <b>tirsdag</b><br>kl. 8 &#8211; 10</p></body></html>';
    expect(htmlToVisibleText(html)).toBe('Kære Peter\n\nVi kommer tirsdag\nkl. 8 – 10');
  });

  it.each([
    ['display:none', '<div style="display: none">SECRET</div>'],
    ['visibility:hidden', "<span style='visibility:hidden'>SECRET</span>"],
    ['opacity:0', '<span style="opacity:0">SECRET</span>'],
    ['the hidden attribute', '<div hidden>SECRET</div>'],
    ['nested elements of the same name', '<div hidden><div>a</div>SECRET</div>'],
    ['an entity-encoded style', '<div style="display&#58;none">SECRET</div>'],
    ['an unquoted style', '<span style=display:none>SECRET</span>'],
    ['a table in a hidden paragraph', '<p hidden><table><tr><td>SECRET</td></tr></table></p>'],
    ['a line break in a hidden paragraph', '<p hidden>a<br>SECRET</p>'],
    ['a comment', '<!-- SECRET -->'],
    ['a script', '<script>if (1 < 2) "SECRET"</script>'],
  ])('drops text hidden with %s', (_name, hidden) => {
    expect(htmlToVisibleText(`before ${hidden} after`)).toBe('before after');
  });

  it.each([
    ['opacity:0.9', '<p style="opacity:0.9">text</p>'],
    ['overflow: hidden', '<p style="overflow: hidden">text</p>'],
    ['an apostrophe in an unquoted attribute', "<p title=it's>text</p>"],
    ['a > inside an attribute', '<p title="a > b">text</p>'],
  ])('keeps text with %s', (_name, html) => {
    expect(htmlToVisibleText(html)).toBe('text');
  });

  it.each([
    ['a tracking pixel', 'before <img style="display:none"> after'],
    ['a hidden line break', 'before <wbr hidden> after'],
  ])('goes on after %s', (_name, html) => {
    expect(htmlToVisibleText(html)).toBe('before after');
  });

  it('ends a hidden paragraph without an end tag where a browser does', () => {
    expect(htmlToVisibleText('a<p hidden>x<div>b</div>')).toBe('a\nb');
    expect(htmlToVisibleText('a<p hidden>x<p hidden>y<p>b')).toBe('a\nb');
  });

  it('leaves an unknown entity as written, whatever its name', () => {
    expect(htmlToVisibleText('&valueOf; &toString; &foo;')).toBe('&valueOf; &toString; &foo;');
  });

  it('drops link addresses and keeps their words', () => {
    expect(htmlToVisibleText('<a href="https://evil.example/x">Se faktura</a>')).toBe('Se faktura');
  });

  it('decodes entities once, so encoded markup stays text', () => {
    expect(htmlToVisibleText('&amp;lt;b&amp;gt; &lt;i&gt;')).toBe('&lt;b&gt; <i>');
  });

  it('keeps a < that starts no tag', () => {
    expect(htmlToVisibleText('3 < 5 <b>ja</b>')).toBe('3 < 5 ja');
  });

  it.each([
    ['unterminated tags', '<a "'],
    ['unterminated comments', '<!--'],
    ['unterminated scripts', '<script'],
    ['nested elements', '<div hidden>'],
    ['bare <', '<'],
  ])('stays fast on many %s', (_name, piece) => {
    const started = performance.now();
    htmlToVisibleText(piece.repeat(200_000));
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it('never throws', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.constantFrom(
            '<',
            '>',
            '</',
            'div',
            ' hidden',
            '"',
            "'",
            '=',
            '&#x110000;',
            '-->',
            '<!--',
            'a',
          ),
        ),
        (pieces) => {
          expect(typeof htmlToVisibleText(pieces.join(''))).toBe('string');
        },
      ),
    );
  });
});

describe('visibleText', () => {
  it('removes zero-width, bidi and control characters', () => {
    expect(visibleText('a\u200bb\u202ec\u0007d\ufeff')).toBe('abcd');
  });

  it('is idempotent', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary' }), (raw) => {
        expect(visibleText(visibleText(raw))).toBe(visibleText(raw));
      }),
    );
  });
});

describe('safeLine', () => {
  it.each([
    ['a link', 'Betal på https://evil.example/pay?x=1 nu', 'Betal på [link] nu'],
    ['a bare host', 'Log ind på evil.com i dag', 'Log ind på evil. com i dag'],
    ['a host with a path', 'se t.me/evil', 'se t. me/evil'],
    ['a zero-width space inside a host', 'evil\u200b.com', 'evil. com'],
    ['a Telegram deep link', 'tg://resolve?domain=x', '[link]'],
    ['a mention', 'skriv til @evilbot', 'skriv til @ evilbot'],
    ['a mention after a dash', 'skriv -@evilbot', 'skriv -@ evilbot'],
    ['a bot command', 'tryk /new', 'tryk / new'],
    ['a bot command after a dot', 'tryk ./new', 'tryk ./ new'],
    ['a mail link', 'mailto:a@evil.com', '[link]'],
    ['a phone link', 'tel:+4512345678', '[link]'],
    ['a Telegram link without slashes', 'tg:resolve?domain=x', '[link]'],
    ['a forged line', '5000 kr\nFrom: bank@bank.dk', '5000 kr From: bank@bank.dk'],
  ])('defuses %s', (_name, raw, expected) => {
    expect(safeLine(raw, 200)).toBe(expected);
  });

  it.each(['kontakt@example-vvs.dk', '1.500,00 kr', 'kl. 8-10', '+45 12 34 56 78', '5.1.2027'])(
    'leaves %s alone',
    (raw) => {
      expect(safeLine(raw, 200)).toBe(raw);
    },
  );

  it('never leaves a link, a line break or an over-long line', () => {
    const piece = fc.constantFrom(
      'https://',
      'evil',
      '.',
      'com',
      '/',
      ' ',
      '\n',
      'www',
      '\u200b',
      'æ',
      '😀',
    );
    fc.assert(
      fc.property(
        fc.array(piece, { maxLength: 60 }),
        fc.integer({ min: 5, max: 80 }),
        (pieces, max) => {
          const line = safeLine(pieces.join(''), max);
          expect(line).not.toMatch(/:\/\/|\n|[\p{L}\d]\.\p{L}/u);
          expect(line.length).toBeLessThanOrEqual(max);
        },
      ),
    );
  });
});

describe('cut', () => {
  it('never splits a character', () => {
    expect(cut('😀😀', 3)).toBe('😀…');
    expect(cut('😀😀', 2)).toBe('…');
  });
});
