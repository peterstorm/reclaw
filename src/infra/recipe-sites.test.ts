import { describe, expect, it } from 'vitest';
import { parseRecipeUrl } from '../core/recipe-sites.js';
import type { HttpFetch } from './http-fetch.js';
import { readRecipeSites } from './recipe-sites.js';

const at = (url: string) => {
  const parsed = parseRecipeUrl(url);
  if (parsed === null) throw new Error('no recipe');
  return parsed;
};
const LASAGNE = at('https://mummum.dk/lasagne/');
const answering = (answer: () => Response) => {
  const asked: { url: string; init: RequestInit | undefined }[] = [];
  const fetch: HttpFetch = async (url, init) => {
    asked.push({ url, init });
    return answer();
  };
  return { asked, read: readRecipeSites(() => fetch) };
};

describe('a page of a recipe site', () => {
  it('is asked for without a word about the user', async () => {
    const { asked, read } = answering(() => new Response('<p>Lasagne</p>'));
    expect(await read(LASAGNE)).toEqual({ ok: true, value: '<p>Lasagne</p>' });
    expect(asked[0]?.url).toBe(LASAGNE);
    expect(asked[0]?.init?.headers).toEqual({
      Accept: 'text/html',
      'User-Agent': 'personal-recipe-reader/1.0',
    });
  });

  it.each([404, 301])('is an error with HTTP %i, and no redirect is followed', async (status) => {
    const { asked, read } = answering(() => new Response(null, { status }));
    expect(await read(LASAGNE)).toEqual({ ok: false, error: { reason: `HTTP ${status}` } });
    expect(asked[0]?.init?.redirect).toBe('manual');
    expect(asked).toHaveLength(1);
  });

  it('is an error when the site is down', async () => {
    const { read } = answering(() => {
      throw new Error('no route');
    });
    expect(await read(LASAGNE)).toEqual({ ok: false, error: { reason: 'no route' } });
  });

  it('shares its pace with its own site only', async () => {
    let paces = 0;
    const read = readRecipeSites(() => {
      paces += 1;
      return async () => new Response('');
    });
    await read(LASAGNE);
    await read(at('https://mummum.dk/kyllingegryde/'));
    expect(paces).toBe(1);
    await read(at('https://www.valdemarsro.dk/kyllinge-korma/'));
    expect(paces).toBe(2);
  });
});
