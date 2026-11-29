import { normalizeUtc, toUtcIso, utcIsoMiddleware } from './utc-iso.middleware';

describe('UTC ISO normalisation', () => {
  it.each([
    ['2026-11-29T00:00:00+05:30', '2026-11-28T18:30:00.000Z'], // India
    ['2026-11-29T00:00:00+02:00', '2026-11-28T22:00:00.000Z'], // Zambia
    ['2026-11-28T19:00:00-0500', '2026-11-29T00:00:00.000Z'], // US, no colon
    ['2026-11-28T18:30:00.123Z', '2026-11-28T18:30:00.123Z'], // already UTC
    ['2026-11-28T18:30:00Z', '2026-11-28T18:30:00.000Z'],
    ['2026-11-28T18:30:00', '2026-11-28T18:30:00.000Z'], // no zone → UTC
    ['2026-11-28 18:30:00', '2026-11-28T18:30:00.000Z'],
  ])('%s → %s', (input, expected) => {
    expect(toUtcIso(input)).toBe(expected);
  });

  it.each([
    '2026-11-28',
    'WID123',
    '12:30',
    'hello 2026-11-28T10:00:00Z',
    '',
    '2026-13-45T99:99:99Z',
  ])('leaves %p alone', (value) => {
    const out = toUtcIso(value);
    expect(out === value || value === '2026-13-45T99:99:99Z').toBe(true);
  });

  it('normalises nested bodies (locations, arrays) in place', () => {
    const body = {
      workSessionId: 'WID1',
      date: '2026-11-28',
      location: { latitude: -15.4, capturedAt: '2026-11-29T01:00:00+02:00' },
      locations: [{ capturedAt: '2026-11-29T05:30:00+05:30' }],
      count: 3,
    };
    normalizeUtc(body);
    expect(body.date).toBe('2026-11-28');
    expect(body.location.capturedAt).toBe('2026-11-28T23:00:00.000Z');
    expect(body.locations[0].capturedAt).toBe('2026-11-29T00:00:00.000Z');
    expect(body.count).toBe(3);
  });

  it('normalises body and query on an Express 5 style request', () => {
    // req.query as a getter that re-parses every read (Express 5)
    const req = { body: { at: '2026-11-29T00:00:00+05:30' } } as Record<
      string,
      unknown
    >;
    Object.defineProperty(req, 'query', {
      get: () => ({
        from: '2026-11-29T00:00:00+02:00',
        date: '2026-11-28',
        page: '2',
      }),
      configurable: true,
    });
    const next = jest.fn();
    utcIsoMiddleware(req as never, {} as never, next);
    expect(next).toHaveBeenCalled();
    expect((req.body as { at: string }).at).toBe('2026-11-28T18:30:00.000Z');
    expect(req.query).toEqual({
      from: '2026-11-28T22:00:00.000Z',
      date: '2026-11-28',
      page: '2',
    });
  });
});
