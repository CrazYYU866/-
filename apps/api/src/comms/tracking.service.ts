import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { ERROR_CODES, type LocationBatch } from '@kovsh/contracts';
import { sql } from 'drizzle-orm';
import { AppException } from '../common/app-exception';
import { classifyPoint, type GpsQuality } from './gps-quality';
import { ROUTING, type RoutingProvider } from '../geo/routing.provider';
import { OrderCore } from '../orders/order-core';
import type { OrgContext } from '../organizations/org-context.guard';
import { SettingsService } from '../settings/settings.service';
import { RealtimeGateway } from './realtime.gateway';

/**
 * GPS-отслеживание (ТЗ §9; Р-19–21; П-1; П-2).
 * — До «Выехал» заказчик видит место стоянки по данным компании и маршрут от неё; GPS телефона не передаётся и не показывается.
 * — После «Выехал» — живые координаты, пройденное и оставшееся расстояние, ETA; при потере связи — последняя точка и время, без ETA.
 * — После «Прибыл» движение не показывается, координаты собираются для разбора споров; после завершения — сбор прекращается.
 * — Недостоверные точки (скачки, низкая точность, подмена, неверные часы) отмечаются и не показываются; повтор точки не записывается.
 */
@Injectable()
export class TrackingService {
  constructor(
    private readonly core: OrderCore,
    private readonly settings: SettingsService,
    private readonly realtime: RealtimeGateway,
    @Inject(ROUTING) private readonly routing: RoutingProvider,
  ) {}

  async ingest(org: OrgContext, userId: string, batch: LocationBatch): Promise<{ accepted: number; phase: string }> {
    const order = await this.core.get(batch.orderId);
    const shift = order.partner_org_id === org.orgId
      ? (await this.core.shifts(order.id)).find((s) => s.operator_user_id === userId && ['en_route', 'arrived', 'in_progress'].includes(s.status))
      : undefined;
    if (!shift) {
      // Приложение должно остановить передачу: нет активной поездки или работы по этому заказу.
      throw new AppException(ERROR_CODES.TRACKING_NOT_ACTIVE, 'Передача координат по этому заказу не требуется', HttpStatus.CONFLICT);
    }
    const [maxAccuracyM, maxSpeedKmh, maxClockSkewSec] = await Promise.all([
      this.settings.get('gps_max_accuracy_m'),
      this.settings.get('gps_max_speed_kmh'),
      this.settings.get('gps_max_clock_skew_sec'),
    ]);
    // Время отметок «Выехал» и «Прибыл» по часам телефона: точка относится к поездке или к работе на объекте
    // по моменту записи, а не по моменту доставки на сервер (точки из офлайн-очереди приходят позже).
    const marks = (await this.core.db.execute<{ to_status: string; t: Date }>(sql`
      SELECT to_status, device_recorded_at AS t FROM order_status_history
      WHERE shift_id = ${shift.id} AND to_status IN ('shift:en_route', 'shift:arrived') AND device_recorded_at IS NOT NULL`)).rows;
    const startedAt = marks.find((m) => m.to_status === 'shift:en_route')?.t;
    const arrivedAt = marks.find((m) => m.to_status === 'shift:arrived')?.t;
    const phaseOf = (t: number): 'en_route' | 'on_site' =>
      arrivedAt ? (t >= new Date(arrivedAt).getTime() ? 'on_site' : 'en_route') : shift.status === 'en_route' ? 'en_route' : 'on_site';

    // До «Выехал» местоположение не собирается (П-1): такие точки не сохраняются.
    const points = batch.points
      .map((p) => ({ ...p, t: new Date(p.recordedAt).getTime() }))
      .filter((p) => !startedAt || p.t >= new Date(startedAt).getTime())
      .sort((a, b) => a.t - b.t);
    if (!points.length) return { accepted: 0, phase: phaseOf(Date.now()) };

    type Ref = { lat: number; lng: number; accuracy: number | null; t: number; quality: GpsQuality };
    const ref = async (onlyOk: boolean): Promise<Ref | null> => {
      const r = (await this.core.db.execute<{ lat: number; lng: number; accuracy_m: number | null; recorded_at: Date; quality: GpsQuality }>(sql`
        SELECT ST_Y(point::geometry) AS lat, ST_X(point::geometry) AS lng, accuracy_m, recorded_at, quality FROM location_pings
        WHERE shift_id = ${shift.id} AND recorded_at < ${points[0]!.recordedAt}
          AND quality IN ${onlyOk ? sql`('ok')` : sql`('ok', 'jump')`}
        ORDER BY recorded_at DESC LIMIT 1`)).rows[0];
      return r ? { lat: Number(r.lat), lng: Number(r.lng), accuracy: r.accuracy_m, t: new Date(r.recorded_at).getTime(), quality: r.quality } : null;
    };
    let prevOk = await ref(true);
    let prevAny = await ref(false);

    let accepted = 0;
    let lastLive: (typeof points)[number] | null = null;
    for (const p of points) {
      const quality = classifyPoint({ ...p, accuracy: p.accuracy ?? null }, { ok: prevOk, any: prevAny }, { maxAccuracyM, maxSpeedKmh, maxClockSkewSec });
      const phase = phaseOf(p.t);
      // Повторная отправка той же точки (ответ сервера потерялся, очередь отправила ещё раз) не создаёт дубль.
      const res = await this.core.db.execute(sql`
        INSERT INTO location_pings (order_id, shift_id, user_id, point, accuracy_m, speed_mps, heading, battery, phase, quality, recorded_at)
        VALUES (${order.id}, ${shift.id}, ${userId}, ST_SetSRID(ST_MakePoint(${p.lng}, ${p.lat}), 4326)::geography,
          ${p.accuracy ?? null}, ${p.speed ?? null}, ${p.heading ?? null}, ${p.battery ?? null}, ${phase}, ${quality}, ${p.recordedAt})
        ON CONFLICT (order_id, user_id, recorded_at) DO NOTHING`);
      accepted += res.rowCount ?? 0;
      const r: Ref = { lat: p.lat, lng: p.lng, accuracy: p.accuracy ?? null, t: p.t, quality };
      if (quality === 'ok' || quality === 'jump') prevAny = r;
      if (quality === 'ok') {
        prevOk = r;
        if (phase === 'en_route') lastLive = p;
      }
    }
    // Заказчику — только достоверные точки и только в пути (П-2).
    if (lastLive && shift.status === 'en_route') {
      this.realtime.toOrder(order.id, 'tracking.update', { orderId: order.id, lat: lastLive.lat, lng: lastLive.lng, recordedAt: lastLive.recordedAt });
    }
    return { accepted, phase: phaseOf(Date.now()) };
  }

  async view(orderId: string, userId: string) {
    const p = await this.core.participant(orderId, userId);
    if (!p.customer && !p.staffRole && !p.operator) throw new AppException(ERROR_CODES.NOT_FOUND, 'Заказ не найден', HttpStatus.NOT_FOUND);
    return this.build(orderId);
  }

  async build(orderId: string) {
    const order = await this.core.get(orderId);
    const site = { lat: Number(order.site_lat), lng: Number(order.site_lng) };
    if (!order.equipment_unit_id) return { mode: 'none' as const, site };
    const shift = (await this.core.shifts(orderId)).find((s) => s.status !== 'finished' && s.status !== 'cancelled');
    if (!shift || ['completed', 'awaiting_final_payment', 'cancelled', 'cancelled_unpaid', 'refund_pending', 'search_failed'].includes(order.status)) {
      return { mode: 'finished' as const, site };
    }
    if (shift.status === 'pending') {
      const base = (await this.core.db.execute<{ lat: number; lng: number; address: string }>(sql`
        SELECT ST_Y(base_point::geometry) AS lat, ST_X(base_point::geometry) AS lng, base_address AS address FROM equipment_units WHERE id = ${order.equipment_unit_id}`)).rows[0];
      if (!base) return { mode: 'none' as const, site };
      const from = { lat: Number(base.lat), lng: Number(base.lng) };
      const r = await this.routing.route(from, site);
      return {
        mode: 'base' as const,
        site,
        base: { ...from, address: base.address, label: 'Место стоянки (по данным компании)' },
        route: { polyline: [from, site], distanceKm: Math.round(r.distanceMeters / 100) / 10, durationMin: Math.ceil(r.durationSeconds / 60), provider: r.provider },
      };
    }
    if (shift.status === 'en_route') {
      const staleSec = await this.settings.get('tracking_stale_sec');
      const last = (await this.core.db.execute<{ lat: number; lng: number; recorded_at: Date; age_sec: number }>(sql`
        SELECT ST_Y(point::geometry) AS lat, ST_X(point::geometry) AS lng, recorded_at, EXTRACT(EPOCH FROM now() - recorded_at)::int AS age_sec
        FROM location_pings WHERE shift_id = ${shift.id} AND phase = 'en_route' AND quality = 'ok' ORDER BY recorded_at DESC LIMIT 1`)).rows[0];
      if (!last) return { mode: 'live' as const, site, position: null, message: 'Ожидаем координаты машиниста', etaMin: null };
      const traveled = (await this.core.db.execute<{ m: number | null }>(sql`
        SELECT sum(ST_Distance(point, prev)) AS m FROM (
          SELECT point, lag(point) OVER (ORDER BY recorded_at) AS prev FROM location_pings
          WHERE shift_id = ${shift.id} AND phase = 'en_route' AND quality = 'ok') t WHERE prev IS NOT NULL`)).rows[0]?.m ?? 0;
      const position = { lat: Number(last.lat), lng: Number(last.lng), updatedAt: new Date(last.recorded_at).toISOString() };
      const stale = last.age_sec > staleSec;
      const base = { mode: 'live' as const, site, position, stale, traveledKm: Math.round(Number(traveled) / 100) / 10 };
      // Нет свежих координат — показываем последнюю точку и время; ETA и маршрут не выдумываем (Р-19–21).
      if (stale) return { ...base, message: `Нет связи с техникой, последнее обновление ${new Date(position.updatedAt).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })} (МСК)`, etaMin: null, remainingKm: null };
      const r = await this.routing.route(position, site);
      return {
        ...base, etaMin: Math.ceil(r.durationSeconds / 60), remainingKm: Math.round(r.distanceMeters / 100) / 10,
        route: { polyline: [position, site], provider: r.provider },
      };
    }
    // После прибытия движение заказчику не показывается (П-2).
    return { mode: 'on_site' as const, site };
  }
}
