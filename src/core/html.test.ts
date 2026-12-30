import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { type HtmlElement, findElements, readHtml, textOf } from './html.js';

const named = (name: string) => (element: HtmlElement) => element.name === name;
const cells = (html: string) =>
  findElements(readHtml(html), named('tr')).map((row) =>
    findElements(row, named('td')).map(textOf),
  );

describe('readHtml', () => {
  it('knows an element by its id and each of its classes', () => {
    const page = readHtml(
      `<div title="id=no" ID='a&amp;b' class="one  two" class=three>x</div><p class=four>y`,
    );
    const [div] = findElements(page, (element) => element.id === 'a&b');
    expect(div?.classes).toEqual(['one', 'two']);
    expect(findElements(page, ({ classes }) => classes.includes('four')).map(textOf)).toEqual([
      'y',
    ]);
  });

  it('leaves out scripts, styles and comments', () => {
    expect(
      textOf(
        readHtml(
          '<!DOCTYPE html>a<script>if (1<2) "<b>no</b>"</script><style>no</style><!-- <i>no</i> -->b',
        ),
      ),
    ).toBe('a b');
  });

  it.each([
    ['closed', '<table><tr><td>a</td><td>1</td></tr><tr><td>b</td></tr></table>'],
    ['left open', '<table><tr><td>a<td>1<tr><td>b</table>'],
    ['with a stray end', '<table><tr><td>a</div></td><td>1</td></tr></tr><tr><td>b</td></tr>'],
  ])('reads rows and cells that are %s', (_, html) => {
    expect(cells(`<div>${html}</div>`)).toEqual([['a', '1'], ['b']]);
  });

  it('keeps a table inside a cell apart from the row it is in', () => {
    expect(cells('<table><tr><td>a<table><tr><td>in<tr><td>side</table>b<td>1</table>')).toEqual([
      ['a in side b', '1'],
    ]);
  });

  it('puts what follows an element outside it', () => {
    const page = readHtml('<div id="a"><br>in<b>side</b></div>out');
    expect(findElements(page, (element) => element.id === 'a').map(textOf)).toEqual(['in side']);
    expect(textOf(page)).toBe('in side out');
  });

  it('reads letters written as entities, and a lone < as itself', () => {
    expect(textOf(readHtml('&aacute;&nbsp;1 &minus; 2 < 3 &lt;b&gt;'))).toBe('á 1 − 2 < 3 <b>');
  });

  it('never throws, whatever the page', () => {
    const piece = fc.constantFrom(
      ...'<|>|</|table|tr|td|/>|"|\'|=| |<!--|-->|<script>|<constructor>|&amp;|x'.split('|'),
    );
    fc.assert(
      fc.property(fc.array(piece), (pieces) => {
        expect(typeof textOf(readHtml(pieces.join('')))).toBe('string');
      }),
    );
  });
});
