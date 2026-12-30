import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { nettoLinesSchema, nettoLoginUrl, nettoReceiptsSchema, parseNettoReturn } from './netto.js';

// The shapes are those of real answers, with invented products and shops.

it('sends the user to the login page with their address filled in', () => {
  const url = new URL(
    nettoLoginUrl({ email: 'a+b@example.com', codeChallenge: 'challenge', nonce: 'n' }),
  );
  expect(url.origin).toBe('https://p-idp.dsgapps.dk');
  expect(Object.fromEntries(url.searchParams)).toMatchObject({
    clientId: 'customer-program',
    tenantId: '4',
    emailOrPhone: 'a+b@example.com',
    code_challenge: 'challenge',
    code_challenge_method: 'S256',
  });
});

describe('the address the login ends on', () => {
  it.each([
    ['http://localhost/#id_token=x.y.z&code=abc&state='],
    ['http://localhost/#code=abc'],
    ['  http://localhost/?code=abc\n'],
  ])('has the code: %s', (address) => {
    expect(parseNettoReturn(address)).toEqual({ ok: true, value: 'abc' });
  });

  it('gives back any code that was put in it', () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1 }), (code) => {
        const address = `http://localhost/#${new URLSearchParams({ id_token: 'x', code })}`;
        expect(parseNettoReturn(address)).toEqual({ ok: true, value: code });
      }),
    );
  });

  it.each([
    ['abc', 'not an address'],
    ['http://localhost/', 'no code in it'],
    ['http://localhost/#error=login_required&error_description=x', 'login_required'],
  ])('is refused with the reason: %s', (address, issue) => {
    expect(parseNettoReturn(address)).toEqual({
      ok: false,
      error: { kind: 'unreadable', what: 'the address', issues: [issue] },
    });
  });
});

describe('the receipt list', () => {
  const receipt = (fields: Record<string, unknown> = {}) => ({
    id: '1000-11-83-1774441701',
    type: 'full',
    storeName: 'Netto Testby',
    salesTotal: 65.95,
    // The moment of the request, not of the purchase.
    createdAt: '2026-03-27T10:32:13.211Z',
    postingDate: 1774441701,
    ...fields,
  });
  const parse = (...months: readonly unknown[][]) =>
    nettoReceiptsSchema.safeParse({ receiptsList: months.map((receipts) => ({ receipts })) });

  it('is every receipt of every month, on the day it was paid', () => {
    expect(parse([receipt()], [receipt({ id: 'x', type: 'merged' })]).data).toEqual([
      {
        id: '1000-11-83-1774441701',
        date: '2026-03-25',
        hundredths: 6595,
        charged: true,
        linesAt: 'receiptId=1000-11-83-1774441701&type=full',
      },
      expect.objectContaining({ id: 'x', linesAt: 'receiptId=x&type=merged' }),
    ]);
  });

  it.each([
    ['milliseconds', { postingDate: 1774441701000 }],
    ['the end of the id', { postingDate: null, createdAt: null }],
  ])('takes the day from %s as well', (_, fields) => {
    expect(parse([receipt(fields)]).data).toEqual([
      expect.objectContaining({ date: '2026-03-25' }),
    ]);
  });

  it('takes the day in Denmark', () => {
    // 23:30 UTC on the 30th.
    expect(parse([receipt({ postingDate: 1782862200 })]).data).toEqual([
      expect.objectContaining({ date: '2026-07-01' }),
    ]);
  });

  it('asks without a type when the list has none', () => {
    expect(parse([receipt({ id: 'x', type: null })]).data).toEqual([
      expect.objectContaining({ linesAt: 'receiptId=x' }),
    ]);
  });

  it.each([
    ['has no list, as without a login', { bannerImageUrl: 'x' }],
    ['is empty, as without a login', {}],
    [
      'has a receipt without a day',
      { receiptsList: [{ receipts: [receipt({ id: 'x', postingDate: 0 })] }] },
    ],
  ])('is refused when the answer %s', (_, answer) => {
    expect(nettoReceiptsSchema.safeParse(answer).success).toBe(false);
  });
});

describe('the lines of a receipt', () => {
  const line = (fields: Record<string, unknown> = {}) => ({
    articleDescription: 'TEST COLA ',
    ean: 5700000000001,
    salesPrice: 9,
    normalPrice: 20,
    discount: 11,
    qtyInSalesUnit: 1,
    itemType: '01',
    ...fields,
  });
  const cola = {
    productId: '5700000000001',
    name: 'TEST COLA',
    description: '',
    group: 'Netto',
    quantity: 1,
    hundredths: 900,
  };

  it('are the products at what was paid, without deposits', () => {
    const lineItems = [
      line(),
      line({ articleDescription: 'PANT', ean: 8880173, salesPrice: 3, itemType: '02' }),
      line({ salesPrice: 10.95, salesTotal: 21.9, qtyInSalesUnit: 2 }),
      line({ articleDescription: 'TEST BUN', ean: null, qtyInSalesUnit: null }),
    ];
    expect(nettoLinesSchema.parse({ lineItems })).toEqual([
      cola,
      { ...cola, quantity: 2, hundredths: 2190 },
      { ...cola, productId: 'TEST BUN', name: 'TEST BUN' },
    ]);
  });

  it('are refused when there is none: the receipt would never be read again', () => {
    expect(nettoLinesSchema.safeParse({ lineItems: [] }).success).toBe(false);
  });

  it('are read from a list of one as well', () => {
    expect(nettoLinesSchema.parse([{ salesTotal: 9, lineItems: [line()] }])).toEqual([cola]);
  });

  it.each([
    ['nothing', []],
    ['two receipts', [{ lineItems: [] }, { lineItems: [] }]],
    ['no lines', { salesTotal: 9 }],
    ['a product without a price', { lineItems: [line({ salesPrice: null })] }],
    ['a product without a name', { lineItems: [line({ articleDescription: ' ' })] }],
  ])('are refused when the answer has %s', (_, answer) => {
    expect(nettoLinesSchema.safeParse(answer).success).toBe(false);
  });
});
