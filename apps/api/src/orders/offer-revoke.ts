import { sql, type SQL } from 'drizzle-orm';
import type { Database } from '../database/database.module';
import type { JobsService } from '../jobs/jobs.service';

type Executor = Pick<Database, 'execute'>;

/** Отложенное задание: вернуть заказ в поиск после отзыва его открытого предложения (обработчик — MatchingService). */
export const OFFER_REVOKED_JOB = 'offer_revoked';

/**
 * Т-2.2: при снятии техники с линии или отправке на повторную модерацию открытые предложения этой технике закрываются
 * в той же транзакции, что и изменение техники. Строка техники к этому моменту уже заблокирована (UPDATE), поэтому
 * одновременное принятие предложения либо успело раньше, либо увидит новый статус техники и будет отклонено.
 * Заказ возвращается в поиск отдельным заданием: блокировать заказ здесь нельзя (обратный порядок блокировок с принятием).
 */
export async function revokeUnitOffers(tx: Executor, jobs: JobsService, unitCondition: SQL, reason: string): Promise<number> {
  const res = await tx.execute<{ id: string; order_id: string }>(sql`
    UPDATE order_offers SET status = 'revoked', responded_at = now()
    WHERE status = 'pending' AND unit_id IN (SELECT id FROM equipment_units WHERE ${unitCondition})
    RETURNING id, order_id`);
  for (const r of res.rows) {
    await jobs.schedule(OFFER_REVOKED_JOB, { offerId: r.id, orderId: r.order_id, reason }, new Date(), { dedupeKey: `offer:${r.id}:revoked`, tx });
    await jobs.cancel(`offer:${r.id}`, tx);
  }
  return res.rows.length;
}
