import { retryOnWriteConflict } from './transaction-retry.util';

const conflict = () => Object.assign(new Error('WriteConflict'), { code: 112 });

describe('retryOnWriteConflict', () => {
  it('runs again after a write conflict', async () => {
    const run = jest
      .fn()
      .mockRejectedValueOnce(conflict())
      .mockResolvedValue('ok');
    await expect(retryOnWriteConflict(run)).resolves.toBe('ok');
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('does not repeat a normal failure', async () => {
    const run = jest.fn().mockRejectedValue(new Error('van in use'));
    await expect(retryOnWriteConflict(run)).rejects.toThrow('van in use');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('gives up after five tries', async () => {
    const run = jest.fn().mockRejectedValue(conflict());
    await expect(retryOnWriteConflict(run)).rejects.toThrow('WriteConflict');
    expect(run).toHaveBeenCalledTimes(5);
  });
});
