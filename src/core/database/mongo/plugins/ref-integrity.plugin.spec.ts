import { BadRequestException, ConflictException } from '@nestjs/common';
import mongoose, { Schema } from 'mongoose';
import {
  assertNotReferenced,
  deleteRestrictPlugin,
  refIntegrityPlugin,
} from './ref-integrity.plugin';

describe('refIntegrityPlugin', () => {
  const conn = mongoose.createConnection();

  const Customer = conn.model(
    'Customer',
    new Schema({ customerId: String }, { collection: 'customer_master' }),
  );
  const Product = conn.model(
    'Product',
    new Schema({ productId: String }, { collection: 'product_master' }),
  );

  const childSchema = new Schema({
    productId: { type: String, ref: 'Product' },
  });
  const orderSchema = new Schema(
    {
      customerId: { type: String, ref: 'Customer' },
      productIds: { type: [String], ref: 'Product' },
      lines: [childSchema],
      note: String,
    },
    { bufferCommands: false },
  );
  orderSchema.plugin(refIntegrityPlugin);
  childSchema.plugin(refIntegrityPlugin);
  const Order = conn.model('Order', orderSchema);

  const existing: Record<string, string[]> = {
    customerId: ['C1'],
    productId: ['P1', 'P2'],
  };
  const distinct = jest.fn(async (key: string, filter: any) =>
    existing[key].filter((v) => filter[key].$in.includes(v)),
  );

  beforeEach(() => {
    distinct.mockClear();
    (Customer.collection as any).distinct = distinct;
    (Product.collection as any).distinct = distinct;
  });

  afterAll(() => conn.close());

  it('accepts valid references (incl. arrays and subdocument arrays)', async () => {
    const doc = new Order({
      customerId: 'C1',
      productIds: ['P1'],
      lines: [{ productId: 'P2' }],
    });
    await expect(doc.validate()).resolves.toBeUndefined();
  });

  it('rejects a missing scalar reference', async () => {
    const doc = new Order({ customerId: 'NOPE' });
    await expect(doc.validate()).rejects.toThrow(BadRequestException);
  });

  it('rejects a missing reference inside an array and a subdocument', async () => {
    await expect(
      new Order({ productIds: ['P1', 'BAD'] }).validate(),
    ).rejects.toThrow(/Product not found/);
    await expect(
      new Order({ lines: [{ productId: 'BAD2' }] }).validate(),
    ).rejects.toThrow(/BAD2/);
  });

  it('ignores null / empty values', async () => {
    await expect(
      new Order({ customerId: '', productIds: [] }).validate(),
    ).resolves.toBeUndefined();
  });

  it('checks references set through query updates', async () => {
    // No server is connected: if the ref check passes, the query fails later
    // with a connection error instead of BadRequestException.
    const run = (p: Promise<unknown>) =>
      p.then(
        () => null,
        (e) => e,
      );

    expect(
      await run(Order.updateOne({}, { $set: { customerId: 'NOPE2' } }).exec()),
    ).toBeInstanceOf(BadRequestException);
    expect(
      await run(Order.findOneAndUpdate({}, { productIds: ['BAD'] }).exec()),
    ).toBeInstanceOf(BadRequestException);

    const ok = await run(
      Order.updateMany(
        {},
        { $addToSet: { productIds: { $each: ['P1'] } } },
      ).exec(),
    );
    expect(ok).not.toBeInstanceOf(BadRequestException);
    expect(distinct).toHaveBeenCalled();

    distinct.mockClear();
    await run(Order.updateOne({}, { $set: { note: 'x' } }).exec());
    expect(distinct).not.toHaveBeenCalled();
  });
});

describe('assertNotReferenced (delete protection)', () => {
  // Model names must be in BLOCKING_MODELS / REF_KEYS to take part.
  const conn = mongoose.createConnection();
  conn.model('Customer', new Schema({ customerId: String }));
  const Mapping = conn.model(
    'RouteCustomerMapping',
    new Schema({
      customerId: { type: String, ref: 'Customer' },
      status: String,
    }),
  );
  const Sale = conn.model(
    'Sale', // transactional: never blocks
    new Schema({ customerId: { type: String, ref: 'Customer' } }),
  );

  let mappingHit: unknown = null;
  const mappingFind = jest.fn(async () => mappingHit);
  const saleFind = jest.fn(async () => ({ _id: 'sale' }));

  beforeEach(() => {
    mappingFind.mockClear();
    saleFind.mockClear();
    (Mapping.collection as any).findOne = mappingFind;
    (Sale.collection as any).findOne = saleFind;
  });
  afterAll(() => conn.close());

  it('blocks while a live setup record references it', async () => {
    mappingHit = { _id: 'm1' };
    await expect(assertNotReferenced(conn, 'Customer', ['C1'])).rejects.toThrow(
      /still used by RouteCustomerMapping/,
    );
    expect(mappingFind).toHaveBeenCalledWith(
      {
        customerId: { $in: ['C1'] },
        isDeleted: { $ne: true },
        status: { $nin: ['INACTIVE'] },
      },
      expect.any(Object),
    );
  });

  it('allows the delete when only history (sales) references it', async () => {
    mappingHit = null;
    await expect(
      assertNotReferenced(conn, 'Customer', ['C1']),
    ).resolves.toBeUndefined();
    expect(saleFind).not.toHaveBeenCalled();
  });

  it('throws a 409 Conflict', async () => {
    mappingHit = { _id: 'm1' };
    await expect(
      assertNotReferenced(conn, 'Customer', ['C1']),
    ).rejects.toBeInstanceOf(ConflictException);
  });
});

describe('deleteRestrictPlugin (every delete path)', () => {
  const conn = mongoose.createConnection();
  conn.plugin(deleteRestrictPlugin);
  const Customer = conn.model(
    'Customer',
    new Schema(
      { customerId: String, isDeleted: Boolean },
      { bufferCommands: false },
    ),
  );
  const Mapping = conn.model(
    'RouteCustomerMapping',
    new Schema({
      customerId: { type: String, ref: 'Customer' },
      status: String,
    }),
  );

  let referenced = true;
  const targetIds = ['C1'];
  beforeEach(() => {
    (Customer.collection as any).find = jest.fn(() =>
      (async function* () {
        for (const id of targetIds) yield { customerId: id };
      })(),
    );
    (Mapping.collection as any).findOne = jest.fn(async () =>
      referenced ? { _id: 'm' } : null,
    );
  });
  afterAll(() => conn.close());

  const outcome = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e) => e,
    );

  it.each([
    [
      'soft delete (updateOne isDeleted: true)',
      () =>
        Customer.updateOne({ customerId: 'C1' }, { isDeleted: true }).exec(),
    ],
    [
      'soft delete ($set)',
      () => Customer.updateMany({}, { $set: { isDeleted: true } }).exec(),
    ],
    ['deleteOne', () => Customer.deleteOne({ customerId: 'C1' }).exec()],
    ['deleteMany', () => Customer.deleteMany({}).exec()],
    [
      'findOneAndDelete',
      () => Customer.findOneAndDelete({ customerId: 'C1' }).exec(),
    ],
    [
      'document deleteOne',
      () => new Customer({ customerId: 'C1' }).deleteOne(),
    ],
  ])('blocks %s while referenced', async (_label, run) => {
    referenced = true;
    expect(await outcome(run() as Promise<unknown>)).toBeInstanceOf(
      ConflictException,
    );
  });

  it('lets deletes through when nothing live references the record', async () => {
    referenced = false;
    const err = await outcome(Customer.deleteOne({ customerId: 'C1' }).exec());
    expect(err).not.toBeInstanceOf(ConflictException);
  });

  it('ignores ordinary updates', async () => {
    referenced = true;
    const err = await outcome(
      Customer.updateOne({ customerId: 'C1' }, { $set: { name: 'x' } }).exec(),
    );
    expect(err).not.toBeInstanceOf(ConflictException);
    expect((Customer.collection as any).find).not.toHaveBeenCalled();
  });
});
