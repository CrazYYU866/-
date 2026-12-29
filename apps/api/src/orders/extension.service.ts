import { HttpStatus, Injectable, type OnModuleInit } from '@nestjs/common';
import { ERROR_CODES } from '@kovsh/contracts';
import { sql } from 'drizzle-orm';
import { AppException } from '../common/app-exception';
import type { OrgContext } from '../organizations/org-context.guard';
import { SettingsService } from '../settings/settings.service';
import { OrderCore, type OrderRow, type ShiftRow, type Tx } from './order-core';

export const EXTENSION_ASSIGN_DEADLINE_JOB = 'extension_assign_deadline';
const deadlineKey = (extensionId: string) => `extension:${extensionId}:assign`;

const conflict = (code: string, message: string, details?: unknown) => new AppException(code, message, HttpStatus.CONFLICT, details);

export type ExtensionRow = {
  id: string;
  order_id: string;
  shift_id: string;
  hours: number;
  requested_hours: number;
  first_hours: number;
  second_hours: number;
  amount_kopecks: string;
  status: 'awaiting_operator' | 'requested' | 'approved' | 'rejected' | 'cancelled';
  second_member_id: string | null;
  second_user_id: string | null;
  second_shift_id: string | null;
  assign_deadline_at: Date | null;
  partial: boolean;
  note: string | null;
  created_at: Date;
  decided_at: Date | null;
};

/** Делит запрошенное продление: текущему машинисту — до лимита смены, остаток — второму машинисту (Т-6). */
export function splitExtension(shiftHours: number, requested: number, maxShift: number): { first: number; second: number } {
  const first = Math.min(requested, Math.max(0, maxShift - shiftHours));
  return { first, second: requested - first };
}

/**
 * Продление (решение 10, Т-6 — новая редакция К-4).
 * - В пределах 10 ч работы машиниста в смене — как раньше: запрос сразу уходит заказчику.
 * - Сверх 10 ч — остаток выполняет второй машинист той же компании на той же технике. Пока второй машинист не назначен,
 *   заказчик не может подтвердить полное продление. Срок назначения — общий механизм Л-2 (`assignment_deadline_min`),
 *   тот же список и та же проверка машинистов, что при обычном назначении.
 * - Срок истёк или исполнитель сообщил, что машиниста нет, — заказчику предлагается только доступная часть
 *   (до 10 ч работы первого машиниста). Она не включается сама: заказчик подтверждает её отдельно.
 */
@Injectable()
export class ExtensionService implements OnModuleInit {
  constructor(
    private readonly core: OrderCore,
    private readonly settings: SettingsService,
  ) {}

  onModuleInit(): void {
    this.core.jobs.register(EXTENSION_ASSIGN_DEADLINE_JOB, (p) => this.assignDeadline(String(p['orderId']), String(p['extensionId'])));
  }

  /** Машинист запрашивает продление своей идущей смены. */
  async request(org: OrgContext, userId: string, orderId: string, hours: number): Promise<{ id: string; amountKopecks: number; status: ExtensionRow['status']; firstHours: number; secondHours: number }> {
    return this.core.db.transaction(async (tx) => {
      const order = await this.core.lock(tx, orderId);
      if (order.partner_org_id !== org.orgId) throw new AppException(ERROR_CODES.NOT_FOUND, 'Заказ не найден', HttpStatus.NOT_FOUND);
      const shift = (await this.core.shifts(orderId, tx)).find((s) => s.operator_user_id === userId && s.status === 'in_progress');
      if (!shift) throw conflict(ERROR_CODES.ORDER_STATUS_CONFLICT, 'Продление можно запросить во время работы');
      const maxShift = await this.settings.get('max_shift_hours');
      const { first, second } = splitExtension(shift.hours, hours, maxShift);
      // Второй машинист тоже работает не больше лимита смены (Т-5).
      if (second > maxShift) {
        throw new AppException(ERROR_CODES.VALIDATION_FAILED, `За один запрос можно продлить не больше чем на ${first + maxShift} ч`, HttpStatus.BAD_REQUEST, {
          maxHours: first + maxShift,
        });
      }
      const amount = hours * Number(order.hour_price_kopecks);
      const needsOperator = second > 0;
      const deadline = needsOperator ? new Date(Date.now() + (await this.settings.get('assignment_deadline_min')) * 60_000) : null;
      const res = await tx.execute<{ id: string }>(sql`
        INSERT INTO order_extensions (order_id, shift_id, hours, requested_hours, first_hours, second_hours, amount_kopecks, requested_by, status, assign_deadline_at)
        VALUES (${orderId}, ${shift.id}, ${hours}, ${hours}, ${first}, ${second}, ${amount}, ${userId},
          ${needsOperator ? 'awaiting_operator' : 'requested'}, ${deadline?.toISOString() ?? null})
        ON CONFLICT DO NOTHING RETURNING id`);
      const id = res.rows[0]?.id;
      if (!id) throw conflict(ERROR_CODES.CONFLICT, 'Предыдущий запрос ещё не рассмотрен заказчиком');
      if (!needsOperator) {
        await this.core.events.emit({ type: 'order.extension_requested', orderId, userIds: [order.customer_id], payload: { extensionId: id, hours, amountKopecks: amount } }, tx);
        return { id, amountKopecks: amount, status: 'requested' as const, firstHours: first, secondHours: 0 };
      }
      await this.core.jobs.schedule(EXTENSION_ASSIGN_DEADLINE_JOB, { orderId, extensionId: id }, deadline as Date, { dedupeKey: deadlineKey(id), tx });
      await this.core.events.emit({
        type: 'order.extension_operator_needed', orderId, orgId: org.orgId, userIds: await this.core.partnerStaff(org.orgId, tx),
        payload: { extensionId: id, hours, firstHours: first, secondHours: second, deadlineAt: (deadline as Date).toISOString() },
      }, tx);
      await this.core.events.emit({
        type: 'order.extension_pending_operator', orderId, userIds: [order.customer_id],
        payload: { extensionId: id, hours, firstHours: first, secondHours: second },
      }, tx);
      return { id, amountKopecks: amount, status: 'awaiting_operator' as const, firstHours: first, secondHours: second };
    });
  }

  /** Свободные проверенные машинисты на дату смены второго машиниста (тот же список, что при обычном назначении). */
  async availableOperators(org: OrgContext, orderId: string, extensionId: string) {
    const order = await this.core.get(orderId);
    this.assertPartner(order, org);
    const ext = await this.load(this.core.db as never, orderId, extensionId);
    const workDate = await this.secondWorkDate(this.core.db as never, order, ext);
    const res = await this.core.db.execute<{ member_id: string; user_id: string; full_name: string | null; busy: boolean }>(sql`
      SELECT m.id AS member_id, m.user_id, u.full_name,
        EXISTS (SELECT 1 FROM operator_day_assignments d WHERE d.user_id = m.user_id AND d.work_date = ${workDate}::date AND d.status = 'active') AS busy
      FROM organization_members m JOIN users u ON u.id = m.user_id
      WHERE m.org_id = ${org.orgId} AND m.status = 'active' AND m.can_operate AND m.operator_verification = 'approved'
      ORDER BY u.full_name NULLS LAST`);
    return {
      extensionId, workDate,
      operators: res.rows.map((r) => ({ memberId: r.member_id, userId: r.user_id, fullName: r.full_name, busy: r.busy, free: !r.busy })),
    };
  }

  /** Исполнитель назначает второго машиниста на остаток продления — после этого заказчик может подтвердить полное продление. */
  async assignSecondOperator(org: OrgContext, actorUserId: string, orderId: string, extensionId: string, memberId: string): Promise<void> {
    await this.core.db.transaction(async (tx) => {
      const order = await this.core.lock(tx, orderId);
      this.assertPartner(order, org);
      const ext = await this.load(tx, orderId, extensionId, true);
      if (ext.status !== 'awaiting_operator') throw conflict(ERROR_CODES.ORDER_STATUS_CONFLICT, 'Назначение второго машиниста для этого продления уже недоступно');
      const late = await tx.execute<{ late: boolean }>(sql`SELECT ${ext.assign_deadline_at}::timestamptz <= now() AS late`);
      if (late.rows[0]?.late) throw conflict(ERROR_CODES.ORDER_STATUS_CONFLICT, 'Срок назначения второго машиниста истёк');
      const member = await this.eligibleOperator(tx, org.orgId, memberId);
      const shift = await this.shift(tx, ext.shift_id);
      if (shift.operator_user_id === member.user_id) {
        throw conflict(ERROR_CODES.OPERATOR_BUSY, 'Остаток продления выполняет другой машинист: этот уже работает в смене');
      }
      const workDate = await this.secondWorkDate(tx, order, ext);
      try {
        await tx.execute(sql`SAVEPOINT op2`);
        // Один машинист — одна смена в день (П-4); день занят сразу, до подтверждения заказчиком.
        await tx.execute(sql`
          INSERT INTO operator_day_assignments (user_id, work_date, order_id, shift_id, extension_id, org_id, assigned_by)
          VALUES (${member.user_id}, ${workDate}::date, ${orderId}, NULL, ${ext.id}, ${org.orgId}, ${actorUserId})`);
        await tx.execute(sql`RELEASE SAVEPOINT op2`);
      } catch (e) {
        if (((e as { cause?: { code?: string } }).cause ?? (e as { code?: string })).code !== '23505') throw e;
        await tx.execute(sql`ROLLBACK TO SAVEPOINT op2`);
        throw conflict(ERROR_CODES.OPERATOR_BUSY, 'У машиниста уже есть заказ в этот день');
      }
      await tx.execute(sql`
        UPDATE order_extensions SET status = 'requested', second_member_id = ${member.id}, second_user_id = ${member.user_id}
        WHERE id = ${ext.id}`);
      await this.core.jobs.cancel(deadlineKey(ext.id), tx);
      await this.history(tx, order, ext.shift_id, { type: 'partner', id: actorUserId }, 'Назначен второй машинист для продления',
        { extensionId: ext.id, secondUserId: member.user_id, firstHours: ext.first_hours, secondHours: ext.second_hours });
      await this.core.assignmentLog(tx, {
        orderId, shiftId: null, orgId: org.orgId, unitId: order.equipment_unit_id, operatorUserId: member.user_id, kind: 'operator_assigned', actorId: actorUserId,
      });
      await this.core.events.emit({
        type: 'order.extension_requested', orderId, userIds: [order.customer_id],
        payload: { extensionId: ext.id, hours: ext.hours, firstHours: ext.first_hours, secondHours: ext.second_hours, amountKopecks: Number(ext.amount_kopecks) },
      }, tx);
    });
  }

  /** Исполнитель сообщает, что второго машиниста нет, — сразу то же, что по истечении срока. */
  async noSecondOperator(org: OrgContext, actorUserId: string, orderId: string, extensionId: string): Promise<void> {
    await this.core.db.transaction(async (tx) => {
      const order = await this.core.lock(tx, orderId);
      this.assertPartner(order, org);
      const ext = await this.load(tx, orderId, extensionId, true);
      if (ext.status !== 'awaiting_operator') throw conflict(ERROR_CODES.ORDER_STATUS_CONFLICT, 'Продление уже не ждёт назначения машиниста');
      await this.fallbackToAvailable(tx, order, ext, 'no_operator', { type: 'partner', id: actorUserId });
    });
  }

  /** Срок назначения второго машиниста истёк (общий механизм Л-2, `assignment_deadline_min`). Идемпотентно. */
  async assignDeadline(orderId: string, extensionId: string): Promise<void> {
    await this.core.db.transaction(async (tx) => {
      const order = await this.core.lock(tx, orderId);
      const ext = (await tx.execute<ExtensionRow>(sql`SELECT * FROM order_extensions WHERE id = ${extensionId} AND order_id = ${orderId} FOR UPDATE`)).rows[0];
      if (!ext || ext.status !== 'awaiting_operator') return;
      await this.fallbackToAvailable(tx, order, ext, 'deadline', { type: 'system', id: null });
    });
  }

  /**
   * Полное продление не подтверждается; заказчику предлагается только доступная часть — до 10 ч работы первого машиниста.
   * Предложение не активируется само: заказчик подтверждает его отдельно (решение 10, Т-6 п. 6).
   */
  private async fallbackToAvailable(tx: Tx, order: OrderRow, ext: ExtensionRow, why: 'deadline' | 'no_operator', actor: { type: 'partner' | 'system'; id: string | null }): Promise<void> {
    await this.core.jobs.cancel(deadlineKey(ext.id), tx);
    const reason = why === 'no_operator' ? 'Исполнитель: свободного второго машиниста нет' : 'Срок назначения второго машиниста истёк';
    const staff = order.partner_org_id ? await this.core.partnerStaff(order.partner_org_id, tx) : [];
    const operators = await this.core.operatorsOf(order.id, tx);
    if (ext.first_hours <= 0) {
      const note = `Продление невозможно: второго машиниста нет, машинист уже отработал максимум смены`;
      await tx.execute(sql`UPDATE order_extensions SET status = 'cancelled', note = ${note}, decided_at = now() WHERE id = ${ext.id}`);
      await this.history(tx, order, ext.shift_id, actor, reason, { extensionId: ext.id, result: 'cancelled', requestedHours: ext.requested_hours, availableHours: 0, reason: why });
      await this.core.events.emit({ type: 'order.extension_unavailable', orderId: order.id, userIds: [order.customer_id, ...staff, ...operators], payload: { extensionId: ext.id, reason: why, note } }, tx);
      return;
    }
    const amount = ext.first_hours * Number(order.hour_price_kopecks);
    const note = `Доступно ${ext.first_hours} ч из ${ext.requested_hours} ч: второго машиниста нет`;
    await tx.execute(sql`
      UPDATE order_extensions SET status = 'requested', partial = true, hours = first_hours, second_hours = 0,
        amount_kopecks = ${amount}, note = ${note}
      WHERE id = ${ext.id}`);
    // Запись в истории заказа; частичное продление не активируется — ждём отдельного подтверждения заказчика.
    await this.history(tx, order, ext.shift_id, actor, reason, { extensionId: ext.id, result: 'partial_offer', requestedHours: ext.requested_hours, availableHours: ext.first_hours, reason: why });
    await this.core.events.emit({
      type: 'order.extension_partial_offer', orderId: order.id, userIds: [order.customer_id],
      payload: { extensionId: ext.id, availableHours: ext.first_hours, requestedHours: ext.requested_hours, amountKopecks: amount, note },
    }, tx);
    await this.core.events.emit({
      type: 'order.extension_reduced', orderId: order.id, orgId: order.partner_org_id, userIds: [...staff, ...operators],
      payload: { extensionId: ext.id, availableHours: ext.first_hours, requestedHours: ext.requested_hours, reason: why },
    }, tx);
  }

  /**
   * Подтверждение заказчиком (вызывается из OrdersService.decideExtension в его транзакции):
   * продлевает смену первого машиниста и, если есть остаток, создаёт смену второго машиниста сразу после первой.
   * Возвращает id смены второго машиниста (или null).
   */
  async applyApproved(tx: Tx, order: OrderRow, ext: ExtensionRow): Promise<string | null> {
    if (ext.first_hours > 0) {
      await tx.execute(sql`UPDATE order_shifts SET ends_at = ends_at + ${`${ext.first_hours} hours`}::interval, hours = hours + ${ext.first_hours} WHERE id = ${ext.shift_id}`);
    }
    if (ext.second_hours <= 0) return null;
    if (!ext.second_user_id || !ext.second_member_id) {
      throw conflict(ERROR_CODES.EXTENSION_UNAVAILABLE, 'Второй машинист ещё не назначен');
    }
    const shift = await this.shift(tx, ext.shift_id);
    const start = new Date(shift.ends_at);
    const end = new Date(start.getTime() + ext.second_hours * 3_600_000);
    const workDate = await this.localDate(tx, start, order.timezone);
    const ins = await tx.execute<{ id: string }>(sql`
      INSERT INTO order_shifts (order_id, seq, starts_at, ends_at, hours, work_date, operator_user_id, operator_member_id, status)
      VALUES (${order.id}, (SELECT COALESCE(max(seq), 0) + 1 FROM order_shifts WHERE order_id = ${order.id}),
        ${start.toISOString()}, ${end.toISOString()}, ${ext.second_hours}, ${workDate}::date, ${ext.second_user_id}, ${ext.second_member_id}, 'pending')
      RETURNING id`);
    const shiftId = ins.rows[0]?.id as string;
    await tx.execute(sql`UPDATE operator_day_assignments SET shift_id = ${shiftId} WHERE extension_id = ${ext.id} AND status = 'active'`);
    await tx.execute(sql`UPDATE order_extensions SET second_shift_id = ${shiftId} WHERE id = ${ext.id}`);
    return shiftId;
  }

  /**
   * Смена завершилась, а продление так и не подтверждено — оно закрывается: подтвердить его уже нельзя,
   * обязательств (часов, сумм, брони, дня второго машиниста) не возникает.
   */
  async closeOpenForShift(tx: Tx, order: OrderRow, shiftId: string, actor: { type: 'operator' | 'system'; id: string | null }): Promise<void> {
    const res = await tx.execute<ExtensionRow>(sql`
      UPDATE order_extensions SET status = 'cancelled', decided_at = now(), note = COALESCE(note, 'Смена завершена до подтверждения продления')
      WHERE order_id = ${order.id} AND shift_id = ${shiftId} AND status IN ('awaiting_operator', 'requested') RETURNING *`);
    for (const ext of res.rows) {
      await this.core.jobs.cancel(deadlineKey(ext.id), tx);
      await this.releaseSecondOperator(tx, ext.id);
      await this.history(tx, order, shiftId, actor, 'Продление не подтверждено до конца смены', { extensionId: ext.id, result: 'cancelled' });
      await this.core.events.emit({ type: 'order.extension_unavailable', orderId: order.id, userIds: [order.customer_id], payload: { extensionId: ext.id, reason: 'shift_finished' } }, tx);
    }
  }

  private async history(tx: Tx, order: OrderRow, shiftId: string, actor: { type: string; id: string | null }, reason: string, meta: Record<string, unknown>): Promise<void> {
    await tx.execute(sql`
      INSERT INTO order_status_history (order_id, shift_id, from_status, to_status, actor_type, actor_id, reason, meta)
      VALUES (${order.id}, ${shiftId}, ${order.status}, ${order.status}, ${actor.type}, ${actor.id}, ${reason}, ${JSON.stringify(meta)}::jsonb)`);
  }

  /** Продление отклонено или отменено — день второго машиниста освобождается. */
  async releaseSecondOperator(tx: Tx, extensionId: string): Promise<void> {
    await tx.execute(sql`
      UPDATE operator_day_assignments SET status = 'cancelled', ended_at = now()
      WHERE extension_id = ${extensionId} AND shift_id IS NULL AND status = 'active'`);
  }

  async list(orderId: string) {
    const res = await this.core.db.execute<ExtensionRow>(sql`SELECT * FROM order_extensions WHERE order_id = ${orderId} ORDER BY created_at`);
    return res.rows.map(toView);
  }

  // ── Внутреннее ──────────────────────────────────────────────────────────

  private async load(tx: Tx, orderId: string, extensionId: string, forUpdate = false): Promise<ExtensionRow> {
    const res = await tx.execute<ExtensionRow>(sql`
      SELECT * FROM order_extensions WHERE id = ${extensionId} AND order_id = ${orderId} ${forUpdate ? sql`FOR UPDATE` : sql``}`);
    const ext = res.rows[0];
    if (!ext) throw new AppException(ERROR_CODES.NOT_FOUND, 'Запрос на продление не найден', HttpStatus.NOT_FOUND);
    return ext;
  }

  private async shift(tx: Tx, shiftId: string): Promise<ShiftRow> {
    const res = await tx.execute<ShiftRow>(sql`SELECT * FROM order_shifts WHERE id = ${shiftId}`);
    const s = res.rows[0];
    if (!s) throw new AppException(ERROR_CODES.NOT_FOUND, 'Смена не найдена', HttpStatus.NOT_FOUND);
    return s;
  }

  /** Дата смены второго машиниста — по местному времени объекта; начало — сразу после продлённой смены первого. */
  private async secondWorkDate(tx: Tx, order: OrderRow, ext: ExtensionRow): Promise<string> {
    const shift = await this.shift(tx, ext.shift_id);
    const start = new Date(new Date(shift.ends_at).getTime() + ext.first_hours * 3_600_000);
    return this.localDate(tx, start, order.timezone);
  }

  private async localDate(tx: Tx, at: Date, timeZone: string): Promise<string> {
    const res = await tx.execute<{ d: string }>(sql`SELECT to_char((${at.toISOString()}::timestamptz AT TIME ZONE ${timeZone})::date, 'YYYY-MM-DD') AS d`);
    return res.rows[0]?.d as string;
  }

  private async eligibleOperator(tx: Tx, orgId: string, memberId: string): Promise<{ id: string; user_id: string }> {
    const res = await tx.execute<{ id: string; user_id: string }>(sql`
      SELECT id, user_id FROM organization_members
      WHERE id = ${memberId} AND org_id = ${orgId} AND status = 'active' AND can_operate AND operator_verification = 'approved'`);
    const m = res.rows[0];
    if (!m) throw new AppException(ERROR_CODES.OPERATOR_NOT_ELIGIBLE, 'Машинист не найден или не прошёл проверку', HttpStatus.BAD_REQUEST);
    return m;
  }

  private assertPartner(order: OrderRow, org: OrgContext): void {
    if (order.partner_org_id !== org.orgId) throw new AppException(ERROR_CODES.NOT_FOUND, 'Заказ не найден', HttpStatus.NOT_FOUND);
  }
}

export function toView(e: ExtensionRow) {
  return {
    id: e.id,
    hours: e.hours,
    requestedHours: e.requested_hours,
    firstHours: e.first_hours,
    secondHours: e.second_hours,
    amountKopecks: Number(e.amount_kopecks),
    status: e.status,
    partial: e.partial,
    note: e.note,
    secondOperatorAssigned: e.second_user_id !== null,
    assignDeadlineAt: e.assign_deadline_at ? new Date(e.assign_deadline_at).toISOString() : null,
    createdAt: new Date(e.created_at).toISOString(),
    decidedAt: e.decided_at ? new Date(e.decided_at).toISOString() : null,
    // Совместимость с прежним ответом списка продлений.
    amount_kopecks: e.amount_kopecks,
    created_at: e.created_at,
    decided_at: e.decided_at,
  };
}
