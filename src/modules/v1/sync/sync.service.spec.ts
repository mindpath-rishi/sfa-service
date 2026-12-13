// The real SaleService loads Mongoose schemas ts-jest can't evaluate; these
// tests inject a plain mock for it.
jest.mock('../sale/sale.service', () => ({ SaleService: class {} }));

import { SyncService } from './sync.service';

describe('SyncService', () => {
  const insertOne = jest.fn();
  const findOne = jest.fn();
  const updateOne = jest.fn();
  const countDocuments = jest.fn();
  const retrySaleToERP = jest.fn();
  const toArray = jest.fn();
  // Waiting MIS decisions (offline_sync_resolutions) for the uploaded items.
  const resolutionRows = jest.fn().mockResolvedValue([]);
  const collection = {
    insertOne,
    findOne,
    updateOne,
    countDocuments,
    find: jest.fn(() => ({
      toArray: resolutionRows,
      sort: () => ({ limit: () => ({ toArray }) }),
    })),
  };
  const connection = { collection: jest.fn(() => collection) };
  const service = new SyncService(
    connection as never,
    { send: jest.fn(), sendToUser: jest.fn() } as never,
    { retrySaleToERP } as never,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    resolutionRows.mockResolvedValue([]);
  });

  it("applies one salesman's overlapping uploads one after another", async () => {
    const order: string[] = [];
    const apply = jest
      .spyOn(service as any, 'applyUpload')
      .mockImplementation(async (ops: any) => {
        order.push(`start ${ops[0].queueId}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
        order.push(`end ${ops[0].queueId}`);
        return { results: [] };
      });
    const op = (queueId: string) => [
      {
        queueId,
        entity: 'orders',
        operation: 'CREATE',
        localId: 'S1',
        payload: {},
      },
    ];
    await Promise.all([
      service.upload(op('a') as never, 'salesman-1'),
      service.upload(op('b') as never, 'salesman-1'),
    ]);
    expect(order).toEqual(['start a', 'end a', 'start b', 'end b']);
    apply.mockRestore();
  });

  it('records the payment of an offline cash sale once', async () => {
    findOne.mockResolvedValue(null);
    insertOne.mockResolvedValue({ insertedId: 'id-1' });
    await service.upload(
      [
        {
          queueId: 'q-sale',
          entity: 'orders',
          operation: 'CREATE',
          localId: 'SAL1',
          payload: {
            saleId: 'SAL1',
            customerId: 'C1',
            vanId: 'V1',
            type: 'CASH',
            paymentMode: 'CASH',
            paidAmount: 32.5833,
            items: [{ productId: 'P1', pieceQty: 1, piecePrice: 32.5833 }],
          },
        },
      ],
      'salesman-1',
    );
    const payment = insertOne.mock.calls.find(([doc]) => doc.paymentId);
    expect(payment?.[0]).toEqual(
      expect.objectContaining({
        amount: 32.5833,
        status: 'SUCCESS',
        sales: [{ saleId: 'SAL1', amount: 32.5833 }],
      }),
    );
    const sale = insertOne.mock.calls.find(([doc]) => doc.uuid === 'SAL1');
    expect(sale?.[0]).toEqual(
      expect.objectContaining({
        erpSyncStatus: 'PENDING',
        offlineItemCount: 1,
      }),
    );
  });

  it('sends an offline sale to the ERP once, after all its parts arrived', async () => {
    const push = (service as any).pushOfflineSalesToErp.bind(service);
    const check = jest.spyOn(service as any, 'checkOfflineSale');
    findOne.mockResolvedValue({ saleId: 'SAL1', offlineItemCount: 2 });
    updateOne.mockResolvedValue({ modifiedCount: 1 });

    check.mockResolvedValue({ waiting: true, problems: [] });
    await push(new Set(['SAL1']));
    expect(retrySaleToERP).not.toHaveBeenCalled();

    check.mockResolvedValue({ waiting: false, problems: [] });
    await push(new Set(['SAL1']));
    expect(retrySaleToERP).toHaveBeenCalledWith('SAL1');

    // Another sync already claimed it: not sent twice.
    retrySaleToERP.mockClear();
    updateOne.mockResolvedValue({ modifiedCount: 0 });
    await push(new Set(['SAL1']));
    expect(retrySaleToERP).not.toHaveBeenCalled();

    // Parts do not match the sale: marked failed, never sent.
    updateOne.mockClear();
    check.mockResolvedValue({
      waiting: false,
      problems: ['lines total 65.17, sale total 32.58'],
    });
    await push(new Set(['SAL1']));
    expect(retrySaleToERP).not.toHaveBeenCalled();
    expect(updateOne.mock.calls[0][1].$set).toEqual(
      expect.objectContaining({ erpSyncStatus: 'FAILED' }),
    );
    check.mockRestore();
  });

  describe('checkOfflineSale', () => {
    const sale = {
      saleId: 'SAL1',
      totalValue: 32.5833,
      totalQty: 2,
      paidAmount: 32.5833,
      paymentMode: 'CASH',
    };
    const line = (productId: string, quantity: number, totalValue: number) => ({
      productId,
      quantity,
      totalValue,
    });
    const run = (lines: unknown[], movements: unknown[], payment: unknown) => {
      const db = {
        collection: (name: string) => ({
          find: () => ({
            toArray: () =>
              Promise.resolve(name === 'sale_items' ? lines : movements),
          }),
          findOne: () => Promise.resolve(payment),
        }),
      };
      const checker = new SyncService(db as never, {} as never, {} as never);
      return (checker as any).checkOfflineSale(sale, 2);
    };
    const lines = [line('P1', 1, 14.5833), line('P2', 1, 18)];
    const movements = [
      { productId: 'P1', quantity: 1 },
      { productId: 'P2', quantity: 1 },
    ];

    it('waits for lines and stock movements still to come', async () => {
      expect((await run(lines.slice(0, 1), movements, {})).waiting).toBe(true);
      expect((await run(lines, movements.slice(0, 1), {})).waiting).toBe(true);
    });

    it('passes a sale whose parts match', async () => {
      expect(await run(lines, movements, { paymentId: 'PAY1' })).toEqual({
        waiting: false,
        problems: [],
      });
    });

    it('reports doubled lines and a missing payment', async () => {
      const doubled = [line('P1', 2, 29.1666), line('P2', 2, 36)];
      const result = await run(
        doubled,
        [
          { productId: 'P1', quantity: 2 },
          { productId: 'P2', quantity: 2 },
        ],
        null,
      );
      expect(result.waiting).toBe(false);
      expect(result.problems).toEqual([
        'lines total 65.1666, sale total 32.5833',
        'lines have 4 pcs, sale 2',
        'paid 32.5833 but no payment record',
      ]);
    });
  });

  it('does not double a sale item when its upload is retried', async () => {
    // The server already saved this line; the device did not get the reply
    // and uploads it again.
    findOne.mockResolvedValue({
      _id: 'item-1',
      uuid: 'local-item-1',
      saleId: 'SAL1',
      productId: 'P1',
      caseQty: 0,
      pieceQty: 2,
      unitQtyInCase: 12,
      casePrice: 195.5,
      piecePrice: 16.2917,
      version: 1,
      createdOffline: true,
    });
    updateOne.mockResolvedValue({ matchedCount: 1 });
    insertOne.mockResolvedValue({ insertedId: 'audit-1' });

    const { results } = await service.upload(
      [
        {
          queueId: 'q-item',
          entity: 'orderItems',
          operation: 'CREATE',
          localId: 'local-item-1',
          payload: {
            saleId: 'SAL1',
            productId: 'P1',
            caseQty: 0,
            pieceQty: 2,
            unitQtyInCase: 12,
            casePrice: 195.5,
            piecePrice: 16.2917,
          },
        },
      ],
      'salesman-1',
    );

    // Sale lines are never edited after creation: the repeat is acknowledged
    // and the saved line is left as it is.
    expect(
      updateOne.mock.calls.filter(([filter]) => filter?._id === 'item-1'),
    ).toHaveLength(0);
    expect(results[0]).toEqual(
      expect.objectContaining({
        success: true,
        duplicate: true,
        serverId: 'item-1',
      }),
    );
  });

  it('creates a transaction with its stable local UUID and owner', async () => {
    findOne.mockResolvedValue(null);
    insertOne.mockResolvedValue({ insertedId: 'server-1' });
    const result = await service.upload(
      [
        {
          queueId: 'q1',
          entity: 'orders',
          operation: 'CREATE',
          localId: 'local-1',
          payload: {
            saleId: 'SID1',
            customerId: 'C1',
            vanId: 'V1',
            total: 10,
            date: '2026-06-30T04:00:00.000Z',
          },
        },
      ],
      'salesman-1',
    );

    const saleInsert = insertOne.mock.calls.find(
      ([doc]) => doc.uuid === 'local-1',
    );
    expect(saleInsert?.[0]).toEqual(
      expect.objectContaining({
        uuid: 'local-1',
        version: 1,
        employeeId: 'salesman-1',
        date: new Date('2026-06-30T04:00:00.000Z'),
        status: 'COMPLETED',
      }),
    );
    // ownerId is a queue-only marker and is not stored on the record
    expect(saleInsert?.[0]).not.toHaveProperty('ownerId');
    expect(result.results[0]).toEqual(
      expect.objectContaining({ success: true, serverId: 'server-1' }),
    );
  });

  it('treats a repeated CREATE as idempotent', async () => {
    findOne.mockResolvedValue({ _id: 'server-1', version: 2 });
    const result = await service.upload(
      [
        {
          queueId: 'q1',
          entity: 'orders',
          operation: 'CREATE',
          localId: 'local-1',
          payload: { saleId: 'SID1', customerId: 'C1', vanId: 'V1' },
        },
      ],
      'salesman-1',
    );

    // Only the audit entry is written; no second sale record is created
    expect(insertOne.mock.calls.some(([doc]) => doc.uuid === 'local-1')).toBe(
      false,
    );
    expect(result.results[0]).toEqual(
      expect.objectContaining({ success: true, version: 2 }),
    );
  });

  it('applies an older offline update and keeps the replaced server version in the audit log', async () => {
    findOne.mockResolvedValue({ _id: 'server-1', version: 4 });
    const result = await service.upload(
      [
        {
          queueId: 'q1',
          entity: 'visits',
          operation: 'UPDATE',
          localId: 'local-1',
          payload: { version: 2 },
        },
      ],
      'salesman-1',
    );

    // Offline data wins: the record is updated to the next server version
    expect(updateOne).toHaveBeenCalledWith(
      { _id: 'server-1' },
      expect.objectContaining({
        $set: expect.objectContaining({
          version: 5,
          lastSyncSource: 'OFFLINE',
        }),
      }),
    );
    // Nothing is lost: the server version it replaced is recorded in the audit log
    const audit = insertOne.mock.calls.find(([doc]) => doc.auditId);
    expect(audit?.[0]).toEqual(
      expect.objectContaining({
        before: expect.objectContaining({ version: 4 }),
      }),
    );
    expect(result.results[0]).toEqual(
      expect.objectContaining({
        success: true,
        conflictResolved: true,
        version: 5,
      }),
    );
  });

  it('rejects an older offline DELETE instead of deleting newer server data', async () => {
    findOne.mockResolvedValue({ _id: 'server-1', version: 4 });
    const result = await service.upload(
      [
        {
          queueId: 'q1',
          entity: 'visits',
          operation: 'DELETE',
          localId: 'local-1',
          payload: { version: 2 },
        },
      ],
      'salesman-1',
    );

    // The newer server record is not soft-deleted
    expect(
      updateOne.mock.calls.some(
        ([filter, update]) =>
          filter._id === 'server-1' && update?.$set?.isDeleted === true,
      ),
    ).toBe(false);
    expect(result.results[0]).toEqual(
      expect.objectContaining({
        success: false,
        conflict: true,
        error: 'VERSION_CONFLICT',
      }),
    );
  });

  it("applies the salesman's DELETE when a Super Admin chose it in MIS", async () => {
    findOne.mockResolvedValue({ _id: 'server-1', version: 4 });
    resolutionRows.mockResolvedValue([
      {
        _id: 'res-1',
        resolutionId: 'SRES1',
        queueId: 'q1',
        localId: 'local-1',
        action: 'APPLY_CLIENT',
      },
    ]);

    const result = await service.upload(
      [
        {
          queueId: 'q1',
          entity: 'visits',
          operation: 'DELETE',
          localId: 'local-1',
          payload: { version: 2 },
        },
      ],
      'salesman-1',
    );

    expect(
      updateOne.mock.calls.some(
        ([filter, update]) =>
          filter._id === 'server-1' && update?.$set?.isDeleted === true,
      ),
    ).toBe(true);
    expect(result.results[0]).toEqual(
      expect.objectContaining({ success: true, version: 5 }),
    );
    // The decision is marked as applied
    expect(updateOne).toHaveBeenCalledWith(
      { _id: 'res-1' },
      { $set: expect.objectContaining({ status: 'APPLIED' }) },
    );
  });

  it('acknowledges a discarded change without touching the server data', async () => {
    findOne.mockResolvedValue({ _id: 'server-1', version: 4 });
    resolutionRows.mockResolvedValue([
      {
        _id: 'res-2',
        resolutionId: 'SRES2',
        queueId: 'q1',
        localId: 'local-1',
        action: 'DISCARD',
      },
    ]);

    const result = await service.upload(
      [
        {
          queueId: 'q1',
          entity: 'orders',
          operation: 'DELETE',
          localId: 'local-1',
          payload: { version: 2 },
        },
      ],
      'salesman-1',
    );

    // Only updatedAt is bumped so the next download restores the server copy
    expect(
      updateOne.mock.calls.some(
        ([, update]) => update?.$set?.isDeleted === true,
      ),
    ).toBe(false);
    expect(updateOne).toHaveBeenCalledWith(
      { _id: 'server-1' },
      { $set: { updatedAt: expect.any(Date) } },
    );
    expect(result.results[0]).toEqual(
      expect.objectContaining({
        success: true,
        discarded: true,
        serverId: 'server-1',
        version: 4,
      }),
    );
    expect(updateOne).toHaveBeenCalledWith(
      { _id: 'res-2' },
      { $set: expect.objectContaining({ status: 'APPLIED' }) },
    );
  });

  it('keeps syncing when the decision lookup fails', async () => {
    resolutionRows.mockRejectedValue(new Error('db down'));
    findOne.mockResolvedValue(null);
    insertOne.mockResolvedValue({ insertedId: 'server-1' });

    const result = await service.upload(
      [
        {
          queueId: 'q1',
          entity: 'orders',
          operation: 'CREATE',
          localId: 'local-1',
          payload: { saleId: 'SID1', customerId: 'C1', vanId: 'V1', total: 1 },
        },
      ],
      'salesman-1',
    );
    expect(result.results[0]).toEqual(
      expect.objectContaining({ success: true }),
    );
  });

  it('recovers an orphaned attendance update as a synced work session', async () => {
    findOne.mockResolvedValue(null);
    insertOne.mockResolvedValue({ insertedId: 'server-work-1' });

    const result = await service.upload(
      [
        {
          queueId: 'q-work',
          entity: 'attendance',
          operation: 'UPDATE',
          localId: 'WORK-94713BED',
          payload: {
            status: 'COMPLETED',
            dayStartTime: '2026-06-30T04:00:00.000Z',
            dayEndTime: '2026-06-30T12:00:00.000Z',
          },
        },
      ],
      'salesman-1',
    );

    expect(insertOne).toHaveBeenCalledWith(
      expect.objectContaining({
        workSessionId: 'WORK-94713BED',
        userId: 'salesman-1',
        status: 'COMPLETED',
      }),
    );
    expect(result.results[0]).toEqual(
      expect.objectContaining({ success: true, serverId: 'server-work-1' }),
    );
  });

  it('recovers an orphaned activity update as a synced activity', async () => {
    findOne.mockResolvedValue(null);
    insertOne.mockResolvedValue({ insertedId: 'server-activity-1' });

    const result = await service.upload(
      [
        {
          queueId: 'q-activity',
          entity: 'activities',
          operation: 'UPDATE',
          localId: 'ACTI-12345678',
          payload: {
            workSessionId: 'WORK-94713BED',
            name: 'Retailing',
            status: 'COMPLETED',
            startTime: '2026-06-30T04:00:00.000Z',
            endTime: '2026-06-30T05:00:00.000Z',
          },
        },
      ],
      'salesman-1',
    );

    expect(insertOne).toHaveBeenCalledWith(
      expect.objectContaining({
        activityId: 'ACTI-12345678',
        userId: 'salesman-1',
        status: 'COMPLETED',
      }),
    );
    expect(result.results[0]).toEqual(
      expect.objectContaining({ success: true, serverId: 'server-activity-1' }),
    );
  });

  it('recovers an abandoned interaction whose arrival never reached the server', async () => {
    findOne.mockResolvedValue(null);
    insertOne.mockResolvedValue({ insertedId: 'server-interaction-1' });

    const result = await service.upload(
      [
        {
          queueId: 'q-interaction',
          entity: 'interactions',
          operation: 'UPDATE',
          localId: 'IID3109443446',
          payload: {
            interactionId: 'IID3109443446',
            employeeId: 'someone-else',
            customerId: '651808980',
            status: 'ABANDONED',
            abandonReason: 'TIMEOUT',
            arrivalTime: '2026-12-11T15:56:15.776Z',
            abandonedAt: '2026-12-12T17:13:03.401Z',
          },
        },
      ],
      'salesman-1',
    );

    expect(insertOne).toHaveBeenCalledWith(
      expect.objectContaining({
        interactionId: 'IID3109443446',
        // Always the authenticated salesman, never the client's value.
        employeeId: 'salesman-1',
        status: 'ABANDONED',
      }),
    );
    expect(result.results[0]).toEqual(
      expect.objectContaining({
        success: true,
        serverId: 'server-interaction-1',
      }),
    );
  });

  it('still refuses an orphaned interaction DELETE', async () => {
    findOne.mockResolvedValue(null);

    const result = await service.upload(
      [
        {
          queueId: 'q-interaction-del',
          entity: 'interactions',
          operation: 'DELETE',
          localId: 'IID0000000001',
          payload: { interactionId: 'IID0000000001' },
        },
      ],
      'salesman-1',
    );

    expect(insertOne).not.toHaveBeenCalledWith(
      expect.objectContaining({ interactionId: 'IID0000000001' }),
    );
    expect(result.results[0]).toEqual(
      expect.objectContaining({ success: false }),
    );
  });

  it('prevents mobile clients from uploading master data', async () => {
    const result = await service.upload(
      [
        {
          queueId: 'q1',
          entity: 'products',
          operation: 'CREATE',
          localId: 'local-1',
          payload: {},
        },
      ],
      'salesman-1',
    );
    expect(result.results[0]).toEqual(
      expect.objectContaining({
        success: false,
        error: 'Master data is read-only',
      }),
    );
  });
});
