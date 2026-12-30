import type { JourneyStack } from './journey-stack.ts';
import { retry } from './refusal-journey.ts';
import { StocktakeRoundService } from '../../../../api/src/services/stocktake-round.service.ts';

/**
 * Writes to a Stocktake Round beside the page, by the Supply Officer `actorId`, each at the version the Round has then.
 * `context` is read on every call.
 */
export const stocktakeRoundsBeside = (context: () => { pool: JourneyStack['pool']; actorId: string }) => {
  const service = () => new StocktakeRoundService({ db: context().pool });
  const versionOf = async (id: string): Promise<number> => (await context().pool.query('SELECT version FROM stocktake_rounds WHERE id = $1', [id])).rows[0].version;
  return {
    closeBeside: async (id: string) => service().close(context().actorId, id, { expected_version: await versionOf(id) }, retry()),
    reopenBeside: async (id: string) => service().reopen(context().actorId, id, { expected_version: await versionOf(id), reason: 'พบว่านับผิด' }, retry()),
    voidBeside: async (id: string) => service().void(context().actorId, id, { expected_version: await versionOf(id), reason: 'เปิดผิด' }, retry()),
    renameBeside: async (id: string, name: string) => service().edit(context().actorId, id, { expected_version: await versionOf(id), name }, retry()),
  };
};
