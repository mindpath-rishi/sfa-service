import { ExpenseController } from './expense.controller';
import { ExpenseService } from './expense.service';

describe('ExpenseController', () => {
  const preview = jest.fn().mockResolvedValue({});
  const create = jest.fn().mockResolvedValue({});
  const controller = new ExpenseController({
    preview,
    create,
  } as unknown as ExpenseService);

  it('preview passes the selected cycle', async () => {
    await controller.preview({ weekStart: '2026-11-23' });
    expect(preview).toHaveBeenCalledWith({ weekStart: '2026-11-23' });
  });

  it('create passes the selected cycle (empty body → current week)', async () => {
    await controller.create({ weekStart: '2026-11-23' });
    expect(create).toHaveBeenCalledWith({ weekStart: '2026-11-23' });
    await controller.create(undefined as never);
    expect(create).toHaveBeenLastCalledWith({});
  });
});
