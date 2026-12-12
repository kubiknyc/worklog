/** Counting the unsent work a change of account would delete, in the real queue. */
import { openDb } from '../db/open.native';
import { createPlatformRepository } from './platformRepo.native';

jest.mock('../db/open.native', () => ({ openDb: jest.fn() }));
jest.mock('../supabase/client', () => ({
  supabase: { auth: { getSession: async () => ({ data: { session: null } }) } },
}));
jest.mock('../sync/engine.native', () => ({
  // What the real engine publishes before its first read, or when that fails.
  createSyncEngine: () => ({ getState: () => ({ pending: 0, parked: 0 }) }),
}));
jest.mock('./sqliteRepo.native', () => ({ createSqliteRepo: () => ({}) }));
jest.mock('./weatherFill', () => ({ fillWeather: jest.fn() }));
jest.mock('../lib/observability.native', () => ({ reportSyncIncident: jest.fn() }));

const getFirstAsync = jest.fn();
const readUnsent = async () => {
  jest.mocked(openDb).mockResolvedValue({ getFirstAsync } as never);
  return (await createPlatformRepository(null)).readUnsent?.();
};

it('counts every queued row, failed ones too, and says whose they are', async () => {
  getFirstAsync.mockImplementation(async (sql: string) =>
    /COUNT\(\*\).* FROM sync_mutations$/.test(sql) ? { n: 2 } : { value: 'u-pat' },
  );
  expect(await readUnsent()).toEqual({ count: 2, ownerUserId: 'u-pat' });
});

it('has no owner before anyone has signed in', async () => {
  getFirstAsync.mockImplementation(async (sql: string) => (/COUNT/.test(sql) ? { n: 0 } : null));
  expect(await readUnsent()).toEqual({ count: 0, ownerUserId: null });
});

it('fails, instead of answering zero, when the queue cannot be read', async () => {
  getFirstAsync.mockRejectedValue(new Error('database is locked'));
  await expect(readUnsent()).rejects.toThrow('database is locked');
});
