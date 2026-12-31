import { describe, expect, it } from 'vitest';
import {
  SITES,
  bookmarkedDishes,
  dishesAmong,
  listingsOf,
  parseRecipeUrl,
} from './recipe-sites.js';

describe('the address of a recipe', () => {
  it.each([
    ['https://mummum.dk/lasagne/', 'https://mummum.dk/lasagne/'],
    ['https://mummum.dk/lasagne', 'https://mummum.dk/lasagne/'],
    [
      'https://valdemarsro.dk/kyllinge-korma/?utm_source=x#top',
      'https://www.valdemarsro.dk/kyllinge-korma/',
    ],
    [
      'https://www.arla.dk/opskrifter/chili-con-carne/',
      'https://www.arla.dk/opskrifter/chili-con-carne/',
    ],
    [
      'https://ullasopskrifter.dk/opskrift/gullasch-2',
      'https://ullasopskrifter.dk/opskrift/gullasch-2',
    ],
  ])('%s is %s', (text, url) => {
    expect(parseRecipeUrl(text)).toBe(url);
  });

  it.each([
    'https://example.test/lasagne/',
    'https://mummum.dk.example.test/lasagne/',
    'https://user@mummum.dk:8443/lasagne/',
    'http://mummum.dk/lasagne/',
    'file:///etc/passwd',
    'https://mummum.dk/',
    'https://mummum.dk/opskrifter/aftensmad/lasagne/',
    'https://www.arla.dk/opskrifter/inspiration/lasagne/',
    'lasagne-1',
    '',
  ])('is not %s', (text) => {
    expect(parseRecipeUrl(text)).toBeNull();
  });
});

it('has listings on the site itself, none of which is taken for a recipe', () => {
  for (const site of SITES)
    for (const listing of listingsOf(site)) {
      expect(listing.startsWith(`${site.origin}/`)).toBe(true);
      expect(dishesAmong([listing])).toEqual([]);
    }
});

it('takes the dishes that last a weekend, each once', () => {
  const at = (slug: string) => `https://mummum.dk/${slug}/`;
  const links = [
    'kyllingegryde',
    'kyllingegryde',
    'lasagne',
    'laks-i-fad',
    'kold-suppe',
    'tiramisu',
    'gryderetter',
  ];
  expect(dishesAmong(links.map(at)).map(({ title }) => title)).toEqual([
    'kyllingegryde',
    'lasagne',
  ]);
});

it('reads the bookmarks of the note, those of other sites left out', () => {
  const note = `# Recipes
- [Korma](https://www.valdemarsro.dk/kyllinge-korma/)
- [Pizza](https://www.valdemarsro.dk/pizza/)
- [Stew](https://example.test/gryde/)
- [[personal/recipes/food-plan|Food Plan]]
- [No address]( Arla)`;
  expect(bookmarkedDishes(note)).toEqual([
    { id: 'https://www.valdemarsro.dk/kyllinge-korma/', title: 'kyllinge korma', popular: false },
  ]);
});
