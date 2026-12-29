import { describe, it, expect } from 'vitest';
import type { ApiHarness } from '../integration/support/api-harness.ts';
import { lockHelpers } from '../integration/support/lock-helpers.ts';

// What a lock order test reads when the write it holds back never waits (#394 retro, decision 8169174097).
describe('whileHolding when what it waits for does not come', () => {
  const ID = '00000000-0000-4000-8000-000000000000';
  const client = { query: async () => ({ rows: [] }), release: () => {} };
  const { whileHolding } = lockHelpers(() => ({ api: { pool: { connect: async () => client } } as unknown as ApiHarness }));
  const nothingWaited = async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    throw new Error('expected 0 to be greater than or equal to 1');
  };
  const failureOf = (writes: () => Promise<unknown>[]): Promise<Error> =>
    whileHolding('units', ID, writes, nothingWaited).then(
      () => expect.unreachable('whileHolding passed'),
      (error: Error) => error
    );

  it('names the answer of each write that ended before the lock was released, and keeps the failure', async () => {
    const failure = await failureOf(() => [
      Promise.resolve({ statusCode: 400, body: '{"message":"is_active is required"}' }),
      Promise.reject(new Error('socket closed')),
    ]);
    expect(failure.message).toBe(
      'expected 0 to be greater than or equal to 1\n' +
        'These writes ended before the lock was released:\n' +
        '  400 {"message":"is_active is required"}\n' +
        '  Error: socket closed'
    );
  });

  it('leaves the failure as it is when every write was still running', async () => {
    const failure = await failureOf(() => [new Promise((resolve) => setTimeout(() => resolve({ statusCode: 200, body: '{}' }), 50))]);
    expect(failure.message).toBe('expected 0 to be greater than or equal to 1');
  });
});
