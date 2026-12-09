import mongoose, { Schema } from 'mongoose';
import {
  buildSearchTokens,
  searchTerms,
  searchTokensPlugin,
} from './search-tokens.plugin';

describe('search tokens', () => {
  it('stores lowercase word prefixes (2..15 chars), accents folded', () => {
    const tokens = buildSearchTokens(['Ali Shop', 'Café', null, 'CUST01']);
    expect(tokens).toEqual(
      expect.arrayContaining([
        'al',
        'ali',
        'sh',
        'shop',
        'ca',
        'cafe',
        'cu',
        'cust01',
      ]),
    );
    expect(tokens).not.toContain('a');
    expect(buildSearchTokens(['x'])).toEqual(['x']);
    expect(
      Math.max(...buildSearchTokens(['a'.repeat(30)]).map((t) => t.length)),
    ).toBe(15);
  });

  it('turns input into distinct, capped query terms', () => {
    expect(searchTerms('  Ali  SHO ali ')).toEqual(['ali', 'sho']);
    expect(searchTerms('')).toEqual([]);
    expect(searchTerms('a'.repeat(30))[0]).toHaveLength(15);
    expect(searchTerms('a b c d e f g h i j')).toHaveLength(8);
  });

  it('every query term is among the stored tokens of a matching doc', () => {
    const stored = new Set(
      buildSearchTokens(['Ali General Shop', 'Ravi Kumar']),
    );
    expect(searchTerms('ali sho').every((t) => stored.has(t))).toBe(true);
    expect(searchTerms('gen rav').every((t) => stored.has(t))).toBe(true);
    expect(searchTerms('hop').every((t) => stored.has(t))).toBe(false);
  });

  describe('plugin hooks', () => {
    const conn = mongoose.createConnection();
    conn.set('bufferCommands', false);
    const schema = new Schema({ name: String, ownerName: String });
    schema.plugin(searchTokensPlugin, { fields: ['name', 'ownerName'] });
    const Model = conn.model('SearchTokensSpec', schema);

    afterAll(() => conn.close());

    it('declares an indexed, hidden searchTokens field', () => {
      expect(schema.path('searchTokens')).toBeDefined();
      expect((schema.path('searchTokens') as any).options.select).toBe(false);
      expect(schema.indexes()).toContainEqual([
        { searchTokens: 1 },
        expect.anything(),
      ]);
    });

    it('sets tokens on save', async () => {
      const doc = new Model({ name: 'Ali Shop', ownerName: 'Ravi' });
      const spy = jest
        .spyOn(Model.collection, 'insertOne')
        .mockResolvedValue({ acknowledged: true, insertedId: doc._id } as any);
      await doc.save().catch(() => undefined);
      spy.mockRestore();
      expect(doc.get('searchTokens')).toEqual(
        expect.arrayContaining(['ali', 'shop', 'ravi']),
      );
    });

    it('sets tokens on insertMany', async () => {
      const docs: any[] = [{ name: 'Ali Shop', ownerName: 'Ravi' }];
      let inserted: any;
      const spy = jest
        .spyOn(Model.collection, 'insertMany')
        .mockImplementation((arr: any) => {
          inserted = arr;
          return Promise.resolve({
            acknowledged: true,
            insertedCount: arr.length,
            insertedIds: {},
          }) as any;
        });
      await Model.insertMany(docs).catch(() => undefined);
      spy.mockRestore();
      expect(inserted?.[0]?.searchTokens).toEqual(
        expect.arrayContaining(['ali', 'shop', 'ravi']),
      );
    });
  });
});
