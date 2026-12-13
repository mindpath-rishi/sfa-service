describe('business day helpers', () => {
  const load = (zone?: string) => {
    jest.resetModules();
    if (zone) process.env.APP_TIMEZONE = zone;
    else delete process.env.APP_TIMEZONE;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('./timezone') as typeof import('./timezone');
  };
  afterEach(() => {
    delete process.env.APP_TIMEZONE;
    process.env.TZ = 'UTC';
  });

  it('UTC: same as setHours on a UTC clock', () => {
    const { startOfBusinessDay, endOfBusinessDay } = load();
    const at = new Date('2026-12-12T18:35:17.309Z');
    expect(startOfBusinessDay(at).toISOString()).toBe(
      '2026-12-12T00:00:00.000Z',
    );
    expect(endOfBusinessDay(at).toISOString()).toBe('2026-12-12T23:59:59.999Z');
  });

  it('Zambia (UTC+2): 23:30 UTC is already the next day', () => {
    const { startOfBusinessDay, endOfBusinessDay } = load('Africa/Lusaka');
    const at = new Date('2026-12-12T23:30:00Z');
    expect(startOfBusinessDay(at).toISOString()).toBe(
      '2026-12-12T22:00:00.000Z',
    );
    expect(endOfBusinessDay(at).toISOString()).toBe('2026-12-13T21:59:59.999Z');
  });

  it('India (UTC+5:30): 00:05 IST belongs to that IST day', () => {
    const { startOfBusinessDay } = load('Asia/Kolkata');
    expect(
      startOfBusinessDay(new Date('2026-12-12T18:35:00Z')).toISOString(),
    ).toBe('2026-12-12T18:30:00.000Z');
  });
});
