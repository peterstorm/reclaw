import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parseCoopReceipt, parseDanishAmount } from './coop-receipt.js';

// Made-up receipts, in the structure of Coop's page.

const danish = (hundredths: number): string => {
  const [kroner = '', rest = ''] = (Math.abs(hundredths) / 100).toFixed(2).split('.');
  const grouped = kroner.replace(/\B(?=(\d{3})+$)/g, '.');
  return `${hundredths < 0 ? '-' : ''}${grouped},${rest}`;
};
const item = (text: string, amount: string) => `<tr><td>${text}</td><td>${amount}</td></tr>`;
const discount = (amount: string) =>
  `<tr class="receipt-table-subitem"><td>Rabat</td><td>${amount}</td></tr>`;

const page = (rows: string, total = '40,00') => {
  const [kroner, hundredths] = total.split(',');
  return `<!DOCTYPE html><html><head><script>var x = '<table class="receipt-table">';</script></head>
<body><div id="newReceiptView">
<div class="store-info">Opdigtet Butik, Testvej 1, CVR 12345678</div>
<div class="paid-total">I alt <span class="paid-total-price">${kroner}<span class="paid-total-price-coin">,${hundredths}</span></span> kr.</div>
<table class="total-info"><tr><td>Rabat i alt</td><td>-5,90</td></tr></table>
<table class="receipt-table">${rows}</table>
<table class="payment-info-table"><tr><td>Betalingskort XXXX 0000</td><td>${total}</td></tr></table>
<div class="member">Medlemsnummer 9999000011</div></div>
<div id="oldReceiptView"><pre>AT BETALE    ${total}</pre></div></body></html>`;
};
const read = (rows: string, total?: string) => parseCoopReceipt('r-1', page(rows, total));
const line = (name: string, quantity: number, hundredths: number) => ({
  productId: name,
  name,
  description: '',
  group: 'Coop',
  quantity,
  hundredths,
});

describe('parseCoopReceipt', () => {
  it('reads the products with their number, less the discounts below them', () => {
    const rows = [
      item('2 x TESTM&AElig;LK', '25,90'),
      '<tr><td colspan="2">&aacute; 12,95</td></tr>',
      discount('-4,90'),
      discount('−1,00'),
      '<tr><td>&nbsp;</td></tr>',
      item('OPDIGTET RUGBRØD 7 x 100 G', '20,00'),
    ].join('');
    expect(read(rows)).toEqual({
      ok: true,
      value: {
        hundredths: 4000,
        lines: [line('TESTMÆLK', 2, 2000), line('OPDIGTET RUGBRØD 7 x 100 G', 1, 2000)],
      },
    });
  });

  it('leaves deposits out of the products, but not a product that only sounds like one', () => {
    const rows =
      item('2 x PANT', '2,00') +
      item('PANT B', '2,00') +
      item('+ PANT', '1,00') +
      item('PANTERTEST', '35,00');
    expect(read(rows)).toMatchObject({
      ok: true,
      value: { hundredths: 4000, lines: [line('PANTERTEST', 1, 3500)] },
    });
  });

  it('reads a receipt with money back', () => {
    expect(read(item('TESTVARE', '-1.250,50'), '-1.250,50')).toMatchObject({
      ok: true,
      value: { hundredths: -125_050, lines: [line('TESTVARE', 1, -125_050)] },
    });
  });

  it.each([
    [
      'another table row',
      item('TESTVARE', '40,00') + item('Vejet', '0,5 kg'),
      'an unknown kind of row',
    ],
    [
      'a third cell',
      '<tr><td>TESTVARE</td><td>40,00</td><td>x</td></tr>',
      'an unknown kind of row',
    ],
    ['an amount without a name', item('', '40,00'), 'an unknown kind of row'],
    [
      'a discount first',
      discount('-1,00') + item('TESTVARE', '41,00'),
      'a discount without a product',
    ],
    ['no rows', '', 'no products'],
    ['a line missing', item('TESTVARE', '38,99'), 'the products do not fit the total'],
  ])('guesses nothing about %s', (_, rows, issue) => {
    expect(read(rows)).toEqual({
      ok: false,
      error: { kind: 'unreadable', what: 'receipt r-1', issues: [issue] },
    });
  });

  it('allows for the øre of discount that the till never gave, and for no more', () => {
    expect(read(item('TESTVARE', '40,00') + discount('-0,02'))).toMatchObject({ ok: true });
    expect(read(item('TESTVARE', '39,00'))).toMatchObject({ ok: true });
    expect(read(item('TESTVARE', '41,00'))).toMatchObject({ ok: true });
    expect(read(item('TESTVARE', '41,01'))).toMatchObject({ ok: false });
  });

  it.each([
    ['<html><body>Log ind</body></html>', 'no receipt on the page'],
    [page('').replaceAll('paid-total-price', 'other'), 'no total'],
    [page('').replace('"paid-total-price-coin"', '"other"'), 'no total'],
    [page('', 'x,yy'), 'no total'],
  ])('is no receipt: page %#', (html, issue) => {
    expect(parseCoopReceipt('r-1', html)).toMatchObject({ ok: false, error: { issues: [issue] } });
  });

  it('accounts for every øre of the total, and names nobody', () => {
    const product = fc.record({
      name: fc.constantFrom('TESTMÆLK', 'BRØD', 'PANT', 'OST'),
      hundredths: fc.integer({ min: 100, max: 500_000 }),
      off: fc.integer({ min: 0, max: 99 }),
    });
    fc.assert(
      fc.property(fc.array(product, { minLength: 1 }), (products) => {
        const total = products.reduce((all, { hundredths, off }) => all + hundredths - off, 0);
        const rows = products.map(
          ({ name, hundredths, off }) =>
            item(name, danish(hundredths)) + (off === 0 ? '' : discount(danish(-off))),
        );
        const receipt = read(rows.join(''), danish(total));
        if (!receipt.ok) throw new Error(receipt.error.kind);
        const deposits = products
          .filter(({ name }) => name === 'PANT')
          .reduce((all, { hundredths, off }) => all + hundredths - off, 0);
        expect(receipt.value.lines.reduce((all, { hundredths }) => all + hundredths, 0)).toBe(
          receipt.value.hundredths - deposits,
        );
        expect(JSON.stringify(receipt)).not.toMatch(/9999000011|XXXX|Testvej/);
      }),
    );
  });
});

describe('parseDanishAmount', () => {
  it('reads back every amount a receipt can print', () => {
    fc.assert(
      fc.property(fc.integer({ min: -10_000_000, max: 10_000_000 }), (hundredths) => {
        expect(parseDanishAmount(danish(hundredths))).toBe(hundredths);
      }),
    );
  });

  it.each(['', '12', '12.50', '1.23,00', '12,5', '12,95 kr', '1,95 x 2', '--1,00'])(
    'refuses %j',
    (text) => {
      expect(parseDanishAmount(text)).toBeNull();
    },
  );
});
