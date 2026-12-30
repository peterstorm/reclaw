import { describe, expect, it } from 'vitest';
import { prejPrices } from './prej.js';

const row = (fields: Record<string, unknown> = {}) => ({
  chain_slug: 'netto',
  chain_name: 'Netto',
  price: 1700,
  is_offer: false,
  offer_starts: null,
  offer_ends: null,
  multi_buy: null,
  ...fields,
});
const batch = (...prices: unknown[]) => ({ products: [{ id: 7, name: 'Test Cola', prices }] });

const answering = (body: unknown, status = 200, key: string | undefined = 'secret') => {
  const asked: { readonly url: string; readonly authorization: string | null }[] = [];
  const service = prejPrices(async (url, init) => {
    asked.push({ url, authorization: new Headers(init?.headers).get('authorization') });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  }, key);
  return { asked, service };
};

describe('prices', () => {
  it('asks for all products in one request, with the key', async () => {
    const { asked, service } = answering(batch(row()));
    expect(await service.prices([7, 8])).toEqual({
      ok: true,
      value: [{ productId: 7, shop: 'netto', hundredths: 1700, multiBuy: null, offer: null }],
    });
    expect(asked).toEqual([
      {
        url: 'https://api.prej.app/v1/products/batch?ids=7,8',
        authorization: 'Bearer secret',
      },
    ]);
  });

  it.each([
    ['an offer without days', { is_offer: true }, { offer: { from: null, to: null } }],
    [
      'a flyer',
      { offer_starts: '2027-01-01', offer_ends: '2027-01-07' },
      { offer: { from: '2027-01-01', to: '2027-01-07' } },
    ],
    [
      'a multi-buy',
      { multi_buy: { quantity: 4, price: 6000, price_each: 1500 } },
      { multiBuy: { quantity: 4, hundredths: 6000 } },
    ],
  ])('reads %s', async (_, fields, read) => {
    const { service } = answering(batch(row(fields)));
    expect(await service.prices([7])).toMatchObject({ ok: true, value: [read] });
  });

  it('leaves out the chains that are no weekly shopping', async () => {
    const { service } = answering(batch(row({ chain_slug: 'wolt-market' }), row()));
    expect(await service.prices([7])).toMatchObject({ value: [{ shop: 'netto' }] });
  });

  it('asks nothing when nothing is followed', async () => {
    const { asked, service } = answering({});
    expect(await service.prices([])).toEqual({ ok: true, value: [] });
    expect(asked).toEqual([]);
  });

  it.each([
    ['the week is used up', {}, 429, { kind: 'spent' }],
    ['the key is wrong', {}, 401, { kind: 'refused', status: 401 }],
    ['the address is gone', {}, 404, { kind: 'refused', status: 404 }],
    ['the answer is a page', '<html>', 200, { kind: 'unreadable' }],
    ['a price is no whole number of øre', batch(row({ price: 17.5 })), 200, { kind: 'unreadable' }],
  ])('says when %s', async (_, body, status, error) => {
    expect(await answering(body, status).service.prices([7])).toMatchObject({ ok: false, error });
  });

  it('needs a key, and says so without asking', async () => {
    const asked: string[] = [];
    const fetch = async (url: string) => {
      asked.push(url);
      return new Response('{}');
    };
    const noKey = { ok: false, error: { kind: 'no-key' } };
    expect(await prejPrices(fetch, undefined).prices([7])).toEqual(noKey);
    expect(await prejPrices(fetch, '').find('cola')).toEqual(noKey);
    expect(asked).toEqual([]);
  });

  it('says when the service cannot be reached', async () => {
    const service = prejPrices(async () => {
      throw new Error('timed out');
    }, 'secret');
    expect(await service.prices([7])).toEqual({
      ok: false,
      error: { kind: 'unreachable', message: 'timed out' },
    });
  });
});

describe('finding a product', () => {
  it('searches by name', async () => {
    const { asked, service } = answering({
      results: [
        {
          q: 'test cola',
          products: [{ id: 7, name: 'Test Cola', quantity: 1500, unit: 'ml', chains: ['netto'] }],
        },
      ],
    });
    expect(await service.find('test cola')).toEqual({
      ok: true,
      value: [{ id: 7, name: 'Test Cola', size: '1500 ml', shops: ['netto'] }],
    });
    expect(asked[0]?.url).toBe('https://api.prej.app/v1/products/search-batch?q=test+cola&limit=8');
  });

  it('looks a barcode up', async () => {
    const product = { id: 7, name: 'Test Cola', quantity: null, unit: null, prices: [row()] };
    const { asked, service } = answering({ product });
    expect(await service.find('57000000')).toEqual({
      ok: true,
      value: [{ id: 7, name: 'Test Cola', size: '', shops: ['netto'] }],
    });
    expect(asked[0]?.url).toBe('https://api.prej.app/v1/scan/57000000');
  });

  it('finds nothing for a barcode it does not know', async () => {
    const { service } = answering({ error: 'not_found' }, 404);
    expect(await service.find('57000000')).toEqual({ ok: true, value: [] });
  });
});
