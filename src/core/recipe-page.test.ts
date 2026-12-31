import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { linksOf, parseRecipePage } from './recipe-page.js';

const jsonLd = (node: unknown, type = 'application/ld+json') =>
  `<html><head><script type="${type}">${JSON.stringify(node)}</script></head><body></body></html>`;
const STEW = {
  '@type': 'Recipe',
  name: 'Paprikagryde – en klassisk mørbradgryde',
  recipeYield: '4 personer',
  totalTime: 'PT20M',
  cookTime: 'PT1H15M',
  recipeIngredient: ['450 g svinem&oslash;rbrad,  i tern', ' ', '2 løg'],
};
const read = (html: string) => {
  const page = parseRecipePage(html);
  return page.ok ? page.value : page.error.kind;
};

describe('a recipe on a page', () => {
  const stew = {
    title: 'Paprikagryde',
    people: 4,
    // The longer of the two: a site was seen to say less in all than for the cooking.
    minutes: 75,
    ingredients: ['450 g svinemørbrad, i tern', '2 løg'],
  };

  it.each([
    ['by itself', jsonLd(STEW)],
    ['in a list', jsonLd([{ '@type': 'WebPage' }, STEW])],
    ['in a graph', jsonLd({ '@graph': [{ '@type': 'Person' }, { ...STEW, '@type': ['Recipe'] }] })],
    ['with an encoded type', jsonLd(STEW, 'application/ld&#x2B;json')],
    ['after a broken block', `<script type="application/ld+json">{</script>${jsonLd(STEW)}`],
  ])('is read from JSON-LD %s', (_, html) => {
    expect(read(html)).toEqual(stew);
  });

  it('is read from microdata', () => {
    const html = `<h1 itemprop="headline">Paprikagryde</h1><span itemprop="name">A commenter</span>
      <meta itemprop="recipeYield" content="4 personer"><time itemprop="cookTime" datetime="PT1H15M">75</time>
      <li itemprop="recipeIngredient"><b>450 g</b> svinemørbrad, i tern</li><li itemprop="recipeIngredient">2 løg</li>`;
    expect(read(html)).toEqual(stew);
  });

  it.each([
    ['4-6 personer', 4],
    ['4', 4],
    [6, 6],
    ['ca. 34 stk.', null],
    [null, null],
  ])('says for how many: %j is %j', (recipeYield, people) => {
    expect(read(jsonLd({ ...STEW, recipeYield }))).toMatchObject({ people });
  });

  it.each([
    '<p>Moved</p>',
    jsonLd({ ...STEW, recipeIngredient: [] }),
    jsonLd({ ...STEW, name: '***' }),
    '',
  ])('is an error when there is none: %j', (html) => {
    expect(read(html)).toBe('no-recipe');
  });

  it('has a title that is one short line without markup, whatever the site writes', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary', minLength: 1 }), (name) => {
        const page = parseRecipePage(jsonLd({ ...STEW, name }));
        const title = page.ok ? page.value.title : 'none';
        expect(title.length).toBeGreaterThan(0);
        expect(title.length).toBeLessThanOrEqual(60);
        expect(title).not.toMatch(/[\n<>[\]()*_`./]/);
      }),
    );
  });

  it('has a title without an address', () => {
    const page = parseRecipePage(jsonLd({ ...STEW, name: 'Gryde, evil.example/x' }));
    expect(page.ok && page.value.title).toBe('Gryde, evil example x');
  });
});

it('finds where the links of a page go, each once', () => {
  const html =
    '<a href="/a/?x=1#y">A</a><a href="https://b.test/b">B</a><a href="/a/">A</a><a href="http://[">C</a><a name="d">D</a>';
  expect(linksOf(html, 'https://a.test/list/')).toEqual(['https://a.test/a/', 'https://b.test/b']);
});
