import { buildPriceSheets } from './product-price-export';

const products = [
  { productId: '2', name: 'Soap', productSysCode: 'S-2' },
  { productId: '1', name: 'Boom', productSysCode: 'S-1' },
  { productId: '3', name: 'No price', productSysCode: 'S-3' },
];
const price = (
  productId: string,
  code: string,
  name: string,
  base: number,
) => ({
  productId,
  categoryCode: code,
  categoryName: name,
  casePriceExclVat: base,
  casePriceInclVat: base + 0.129,
  piecePriceExclVat: base / 10,
  piecePriceInclVat: base / 5,
  effectiveDate: new Date('2026-05-02T00:00:00Z'),
});
const prices = [
  price('1', 'CO', 'Ndola Invoice', 100),
  price('1', 'LU', 'Lusaka Invoice', 200),
  price('2', 'LU', 'Lusaka Invoice', 50),
];

describe('buildPriceSheets', () => {
  it('province layout: one row per product, one column per province', () => {
    const [cases, pieces] = buildPriceSheets(products, prices, 'province');
    expect(cases.rows).toEqual([
      ['Product Name', 'Product Code', 'Lusaka Invoice', 'Ndola Invoice'],
      ['Boom', 'S-1', 200.13, 100.13],
      ['Soap', 'S-2', 50.13, ''],
    ]);
    expect(pieces.rows[1]).toEqual(['Boom', 'S-1', 40, 20]);
  });

  it('product layout: one row per product and province', () => {
    const [sheet] = buildPriceSheets(products, prices, 'product');
    expect(sheet.rows.slice(1).map((row) => row.slice(0, 3))).toEqual([
      ['Boom', 'S-1', 'Lusaka Invoice'],
      ['Boom', 'S-1', 'Ndola Invoice'],
      ['Soap', 'S-2', 'Lusaka Invoice'],
    ]);
    expect(sheet.rows[1].slice(3)).toEqual([200, 200.13, 20, 40, '2026-05-02']);
  });

  it('sheet names fit the Excel limit', () => {
    for (const layout of ['province', 'product'] as const)
      for (const sheet of buildPriceSheets([], [], layout))
        expect(sheet.name.length).toBeLessThanOrEqual(31);
  });
});
