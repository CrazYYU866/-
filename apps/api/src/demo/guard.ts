import { sql } from 'drizzle-orm';
import type { Database } from '../database/database.module';

/** Телефоны демо-пользователей: +7 900 000-XX-XX (как в infra/codespace/check.cjs). */
export const DEMO_PHONE = /^\+79000000\d{3}$/;

/**
 * Демо-данные никогда не попадают в рабочую базу (решение 10, Т-9; С-1):
 * 1) загрузчик не запускается при NODE_ENV=production;
 * 2) первичная загрузка — только в базу без реальных данных: ни одного пользователя с не-демо телефоном
 *    и ни одной организации или заказа. Так демо не смешается с рабочими данными, даже если NODE_ENV задан неверно.
 */
export function assertNotProduction(nodeEnv: string | undefined): void {
  if (nodeEnv === 'production') throw new Error('Демо-данные нельзя загружать в production');
}

export async function assertEmptyForDemo(db: Pick<Database, 'execute'>): Promise<void> {
  const res = await db.execute<{ users: number; orgs: number; orders: number }>(sql`
    SELECT (SELECT count(*)::int FROM users WHERE phone !~ '^\\+79000000[0-9]{3}$') AS users,
           (SELECT count(*)::int FROM organizations) AS orgs,
           (SELECT count(*)::int FROM orders) AS orders`);
  const r = res.rows[0] ?? { users: 0, orgs: 0, orders: 0 };
  if (r.users > 0 || r.orgs > 0 || r.orders > 0) {
    throw new Error(`В базе уже есть данные (пользователей с реальными телефонами: ${r.users}, организаций: ${r.orgs}, заказов: ${r.orders}) — демо-данные загружаются только в пустую демо-базу`);
  }
}
