jest.mock('../sale/sale.service', () => ({ SaleService: class {} }));
import { OfflineIntegrityService } from './offline-integrity.service';
import { SyncService } from './sync.service';

type Doc = Record<string, any>;

/** Just enough of MongoDB's query language for these checks. */
const get = (doc: Doc, path: string): unknown[] => {
  const [head, ...rest] = path.split('.');
  const value = doc?.[head];
  if (!rest.length) return Array.isArray(value) ? [value, ...value] : [value];
  return (Array.isArray(value) ? value : [value]).flatMap((v) =>
    get(v, rest.join('.')),
  );
};
const matches = (doc: Doc, filter: Doc): boolean =>
  Object.entries(filter).every(([key, cond]) => {
    if (key === '$or') return (cond as Doc[]).some((f) => matches(doc, f));
    const values = get(doc, key);
    if (
      cond &&
      typeof cond === 'object' &&
      !(cond instanceof Date) &&
      !Array.isArray(cond)
    ) {
      return Object.entries(cond).every(([op, arg]: [string, any]) => {
        if (op === '$in') return values.some((v) => arg.includes(v));
        if (op === '$nin') return !values.some((v) => arg.includes(v));
        if (op === '$ne') return !values.some((v) => v === arg);
        if (op === '$gte') return values.some((v: any) => v >= arg);
        if (op === '$gt') return values.some((v: any) => v > arg);
        throw new Error(`op ${op}`);
      });
    }
    return values.some((v) => v === cond);
  });

const fakeDb = (data: Record<string, Doc[]>) => ({
  collection: (name: string) => {
    const docs = (data[name] ??= []);
    return {
      find: (filter: Doc = {}) => {
        let rows = docs.filter((d) => matches(d, filter));
        const cursor = {
          sort: () => cursor,
          project: () => cursor,
          skip: (n: number) => ((rows = rows.slice(n)), cursor),
          limit: (n: number) => ((rows = rows.slice(0, n)), cursor),
          toArray: () => Promise.resolve(rows),
        };
        return cursor;
      },
      findOne: (filter: Doc = {}) =>
        Promise.resolve(docs.find((d) => matches(d, filter)) ?? null),
      aggregate: ([match, group, having]: Doc[]) => ({
        toArray: () => {
          const field = String(group.$group._id).slice(1);
          const counts = new Map<string, number>();
          for (const d of docs.filter((x) => matches(x, match.$match)))
            counts.set(d[field], (counts.get(d[field]) ?? 0) + 1);
          return Promise.resolve(
            [...counts]
              .map(([_id, count]) => ({ _id, count }))
              .filter((g) => matches(g, having.$match)),
          );
        },
      }),
      updateOne: () => Promise.resolve({ modifiedCount: 1 }),
      insertOne: (doc: Doc) => {
        docs.push(doc);
        return Promise.resolve({ insertedId: 'x' });
      },
    };
  },
});

const old = new Date(Date.now() - 60 * 60 * 1000);
const offline = { createdOffline: true, createdAt: old };

describe('OfflineIntegrityService', () => {
  const data: Record<string, Doc[]> = {
    customer_master: [{ _id: 'c', customerId: 'C1' }],
    vans: [{ _id: 'v', vanId: 'V1' }],
    employees: [{ _id: 'e', employeeId: 'E1' }],
    product_master: [{ _id: 'p1', productId: 'P1' }],
    work_sessions: [{ _id: 'w', workSessionId: 'W1' }],
    // The case found in production: every line saved twice, no payment.
    sales: [
      {
        _id: 's1',
        saleId: 'SID1',
        ...offline,
        customerId: 'C1',
        vanId: 'V1',
        employeeId: 'E1',
        workSessionId: 'W1',
        visitId: 'VIS-GONE',
        totalValue: 20,
        totalQty: 2,
        paidAmount: 20,
        paymentMode: 'CASH',
        offlineItemCount: 1,
        positionHierarchy: [{ employeeId: 'E1' }, { employeeId: 'M1' }],
      },
      // Correct sale: must not be listed.
      {
        _id: 's2',
        saleId: 'SID2',
        ...offline,
        customerId: 'C1',
        vanId: 'V1',
        employeeId: 'E1',
        totalValue: 10,
        totalQty: 1,
        paidAmount: 0,
        paymentMode: 'CREDIT',
        offlineItemCount: 1,
        positionHierarchy: [{ employeeId: 'E1' }, { employeeId: 'M1' }],
      },
    ],
    sale_items: [
      {
        _id: 'i1',
        saleItemId: 'I1',
        saleId: 'SID1',
        productId: 'P1',
        ...offline,
        pieceQty: 4,
        piecePrice: 10,
        quantity: 4,
        totalValue: 40,
      },
      {
        _id: 'i2',
        saleItemId: 'I2',
        saleId: 'SID2',
        productId: 'P1',
        ...offline,
        pieceQty: 1,
        piecePrice: 10,
        quantity: 1,
        totalValue: 10,
      },
    ],
    inventory_transactions: [
      {
        _id: 't1',
        transactionId: 'T1',
        referenceNo: 'SID1',
        transactionType: 'SALE',
        productId: 'P1',
        vanId: 'V1',
        quantity: 2,
        ...offline,
      },
      {
        _id: 't2',
        transactionId: 'T2',
        referenceNo: 'SID2',
        transactionType: 'SALE',
        productId: 'P1',
        vanId: 'V1',
        quantity: 1,
        ...offline,
      },
    ],
    payments: [
      {
        _id: 'pay',
        paymentId: 'PAY1',
        ...offline,
        customerId: 'C1',
        amount: 5,
        sales: [{ saleId: 'SID-GONE', amount: 5 }],
      },
    ],
  };
  const connection = fakeDb(data);
  const sync = new SyncService(connection as never, {} as never, {} as never);
  const service = new OfflineIntegrityService(connection as never, sync);

  it('finds every wrong or missing record, across record types', async () => {
    const { data: issues } = await service.list({ page: 1, limit: 50 });
    const byId = Object.fromEntries(
      issues.map((i) => [`${i.entity}:${i.id}`, i]),
    );

    expect(byId['orders:SID1'].problems).toEqual(
      expect.arrayContaining([
        'shop visit VIS-GONE (visitId) not found',
        'P1: line has 4 pcs, stock deducted 2',
        'lines total 40, sale total 20',
        'lines have 4 pcs, sale 2',
        'paid 20 but no payment record',
      ]),
    );
    expect(byId['orders:SID1'].repairable).toBe(true);
    expect(byId['collections:PAY1'].problems).toEqual([
      'paid sale SID-GONE not found',
    ]);
    expect(byId['orders:SID2']).toBeUndefined();
    expect(byId['orderItems:I2']).toBeUndefined();
    expect(byId['inventoryTransactions:T2']).toBeUndefined();
  });

  it('reports a line whose value does not match quantity × price', async () => {
    data.sale_items.push({
      _id: 'i3',
      saleItemId: 'I3',
      saleId: 'SID2',
      productId: 'P1',
      ...offline,
      pieceQty: 1,
      piecePrice: 10,
      quantity: 1,
      totalValue: 99,
    });
    const [issue] = await service.checkEntity('orderItems', undefined, 'I3');
    expect(issue.problems[0]).toMatch(
      /line value 99 but quantity × price − discount is 10/,
    );
  });

  it('reports ids saved twice', async () => {
    data.shop_visits = [
      { _id: 'a', visitId: 'VIS1', ...offline, customerId: 'C1' },
      { _id: 'b', visitId: 'VIS1', ...offline, customerId: 'C1' },
    ];
    const issues = await service.checkEntity('visits');
    expect(issues[0].problems).toContain('shop visit VIS1 is saved 2 times');
  });

  it('waits instead of reporting while a new record is still uploading', async () => {
    data.shop_visits = [
      {
        _id: 'n',
        visitId: 'VIS2',
        createdOffline: true,
        createdAt: new Date(),
        workSessionId: 'W-NOT-YET',
      },
    ];
    const [issue] = await service.checkEntity('visits');
    expect(issue).toEqual(
      expect.objectContaining({ waiting: true, problems: [] }),
    );
  });

  it('hides a record once a super admin accepted it', async () => {
    await service.accept(
      'collections',
      'PAY1',
      { employeeId: 'ADMIN' },
      'checked with the outlet',
    );
    data.offline_integrity_reviews = [
      { entity: 'collections', recordId: 'PAY1', status: 'ACCEPTED' },
    ];
    const { data: issues } = await service.list({
      entity: 'collections',
      page: 1,
      limit: 50,
    });
    expect(issues).toHaveLength(0);
  });

  it('day stock: split rows, closing below zero, mismatch with the van', async () => {
    const stockData: Record<string, Doc[]> = {
      work_sessions: [{ workSessionId: 'W9', status: 'ACTIVE' }],
      // Today's case: a top-up accepted a day late opened a second row.
      van_daily_stock: [
        {
          workSessionId: 'W9',
          vanId: 'V1',
          productId: '38516',
          closingQty: -1,
          createdAt: old,
        },
        {
          workSessionId: 'W9',
          vanId: 'V1',
          productId: '38516',
          closingQty: 1,
          createdAt: old,
        },
        {
          workSessionId: 'W9',
          vanId: 'V1',
          productId: '44143',
          closingQty: -1,
          createdAt: old,
        },
        {
          workSessionId: 'W9',
          vanId: 'V1',
          productId: '26942',
          closingQty: 0,
          createdAt: old,
        },
      ],
      inventories: [
        { vanId: 'V1', productId: '38516', quantity: 0 },
        { vanId: 'V1', productId: '44143', quantity: 0 },
      ],
    };
    const service = new OfflineIntegrityService(
      fakeDb(stockData) as any,
      {} as SyncService,
    );
    const issues = await service.dayStockIssues();
    const byId = new Map(issues.map((issue) => [issue.id, issue.problems]));
    expect([...byId.keys()].sort()).toEqual(['W9~38516', 'W9~44143']);
    expect(byId.get('W9~38516')).toEqual([
      expect.stringContaining('2 day stock rows'),
    ]);
    expect(byId.get('W9~44143')).toEqual([
      expect.stringContaining('Closing stock is -1'),
      expect.stringContaining('van inventory holds 0'),
    ]);
  });
});
