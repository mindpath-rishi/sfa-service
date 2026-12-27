/**
 * Price export sheets.
 *
 * price_master holds one price per product and price region (customer category:
 * Lusaka Invoice, Ndola Invoice …), so the "province" headers are those names.
 */
export const PRICE_EXPORT_LAYOUTS = ['province', 'product'] as const;
export type PriceExportLayout = (typeof PRICE_EXPORT_LAYOUTS)[number];

export type ExportProduct = {
  productId: string;
  name?: string;
  productSysCode?: string;
};

export type ExportPrice = {
  productId: string;
  categoryCode: string;
  categoryName?: string;
  casePriceExclVat?: number;
  casePriceInclVat?: number;
  piecePriceExclVat?: number;
  piecePriceInclVat?: number;
  effectiveDate?: Date;
};

type Cell = string | number;
export type PriceSheet = { name: string; rows: Cell[][] };

const money = (value?: number): Cell =>
  typeof value === 'number' && Number.isFinite(value)
    ? Number(value.toFixed(2))
    : '';

const regionName = (price: ExportPrice) =>
  price.categoryName?.trim() || price.categoryCode;

/**
 * @param prices the current price only: one per product and region
 * Products without any price are left out.
 */
export function buildPriceSheets(
  products: ExportProduct[],
  prices: ExportPrice[],
  layout: PriceExportLayout,
): PriceSheet[] {
  const regions = new Map<string, string>();
  const byProduct = new Map<string, Map<string, ExportPrice>>();
  for (const price of prices) {
    if (!regions.has(price.categoryCode))
      regions.set(price.categoryCode, regionName(price));
    const productPrices = byProduct.get(price.productId) ?? new Map();
    productPrices.set(price.categoryCode, price);
    byProduct.set(price.productId, productPrices);
  }
  const columns = [...regions].sort((a, b) => a[1].localeCompare(b[1]));
  const priced = products
    .filter((product) => byProduct.has(product.productId))
    .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''));
  const identity = (product: ExportProduct): Cell[] => [
    product.name ?? '',
    product.productSysCode || product.productId,
  ];

  if (layout === 'product') {
    return [
      {
        name: 'Product Wise Price',
        rows: [
          [
            'Product Name',
            'Product Code',
            'Province',
            'Case Price Excl. VAT',
            'Case Price Incl. VAT',
            'Piece Price Excl. VAT',
            'Piece Price Incl. VAT',
            'Effective From',
          ],
          ...priced.flatMap((product) =>
            columns.flatMap(([code, name]) => {
              const price = byProduct.get(product.productId)?.get(code);
              if (!price) return [];
              return [
                [
                  ...identity(product),
                  name,
                  money(price.casePriceExclVat),
                  money(price.casePriceInclVat),
                  money(price.piecePriceExclVat),
                  money(price.piecePriceInclVat),
                  price.effectiveDate
                    ? price.effectiveDate.toISOString().slice(0, 10)
                    : '',
                ],
              ];
            }),
          ),
        ],
      },
    ];
  }

  const matrix = (
    name: string,
    field: 'casePriceInclVat' | 'piecePriceInclVat',
  ): PriceSheet => ({
    name,
    rows: [
      ['Product Name', 'Product Code', ...columns.map(([, label]) => label)],
      ...priced.map((product) => [
        ...identity(product),
        ...columns.map(([code]) =>
          money(byProduct.get(product.productId)?.get(code)?.[field]),
        ),
      ]),
    ],
  });
  return [
    matrix('Case Price (Incl. VAT)', 'casePriceInclVat'),
    matrix('Piece Price (Incl. VAT)', 'piecePriceInclVat'),
  ];
}
