import type pg from 'pg';

// How often `asTheOnlyOpenRound` tries a write whose rival Round closed before it could be named.
const OPEN_ROUND_ATTEMPTS = 3;

/** One kind of Round of which one may be open: its unique index, how to read the open one, and the refusal naming it. */
export interface OneOpenRound<Round> {
  index: string;
  openRoundOf: (client: pg.PoolClient) => Promise<Round | null>;
  refusal: (openRound: Round) => Error;
}

/**
 * Runs `write`, which makes a Round open, or refuses while another of its kind is open, naming it (#125 Q17, Q25; #392
 * Q2). The one-open-Round index decides, between concurrent opens and reopens too: a write meeting an uncommitted open
 * Round waits for it and, once that commits, fails; the savepoint keeps the transaction usable to read the Round that is
 * open. When that Round has closed since, nothing is left to name, so the write is tried again.
 */
export async function asTheOnlyOpenRound<Round, T>(client: pg.PoolClient, { index, openRoundOf, refusal }: OneOpenRound<Round>, write: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    await client.query('SAVEPOINT open_round');
    try {
      const result = await write();
      await client.query('RELEASE SAVEPOINT open_round');
      return result;
    } catch (err: any) {
      if (err?.code !== '23505' || err?.constraint !== index) {
        throw err;
      }
      await client.query('ROLLBACK TO SAVEPOINT open_round');
      const openRound = await openRoundOf(client);
      if (openRound) {
        throw refusal(openRound);
      }
      if (attempt === OPEN_ROUND_ATTEMPTS) {
        throw err;
      }
    }
  }
}
