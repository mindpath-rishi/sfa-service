jest.mock('../sale/sale.service', () => ({ SaleService: class {} }));
import { offlineRecordProblems } from './sync.service';

const line = {
  productId: 'P1',
  caseQty: 0,
  pieceQty: 2,
  piecePrice: 10,
  unitQtyInCase: 12,
};

describe('offlineRecordProblems', () => {
  it('accepts a correct sale', () => {
    expect(
      offlineRecordProblems('orders', 'CREATE', {
        saleId: 'SID1',
        customerId: 'C1',
        vanId: 'V1',
        paidAmount: 20,
        items: [line],
      }),
    ).toEqual([]);
  });

  it('rejects changing or deleting a sale record after it was created', () => {
    expect(offlineRecordProblems('orders', 'UPDATE', {})[0]).toMatch(
      /cannot be changed/,
    );
    expect(offlineRecordProblems('orderItems', 'DELETE', {})[0]).toMatch(
      /cannot be deleted/,
    );
  });

  it('reports every wrong field of a sale', () => {
    const problems = offlineRecordProblems('orders', 'CREATE', {
      saleId: 'SID1',
      paidAmount: 50,
      items: [
        { ...line, pieceQty: -1 },
        { productId: '', pieceQty: 0 },
      ],
    });
    expect(problems).toEqual(
      expect.arrayContaining([
        'outlet missing',
        'van missing',
        'line 1: pieceQty is not a valid amount',
        'line 2: product missing',
        'line 2: quantity is zero',
      ]),
    );
    expect(problems.some((p) => p.startsWith('paid 50 is more than'))).toBe(
      true,
    );
  });

  it('rejects a sale without lines, zero stock movements and empty payments', () => {
    expect(
      offlineRecordProblems('orders', 'CREATE', {
        saleId: 'S',
        customerId: 'C',
        vanId: 'V',
        items: [],
      }),
    ).toContain('sale has no lines');
    expect(
      offlineRecordProblems('inventoryTransactions', 'CREATE', {
        productId: 'P',
        vanId: 'V',
        quantity: 0,
      }),
    ).toContain('quantity must be more than zero');
    expect(
      offlineRecordProblems('collections', 'CREATE', {
        customerId: 'C',
        amount: 0,
      }),
    ).toContain('payment amount must be more than zero');
  });

  it('leaves other record types alone', () => {
    expect(offlineRecordProblems('visits', 'UPDATE', { anything: 1 })).toEqual(
      [],
    );
  });
});
