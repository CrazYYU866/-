import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { ERROR_CODES, type QuoteRequest, type QuoteResponse, type QuoteShift, type RequirementValue } from '@kovsh/contracts';
import { inArray, sql, type SQL } from 'drizzle-orm';
import { CatalogService } from '../catalog/catalog.service';
import { AppException } from '../common/app-exception';
import { DB, type Database } from '../database/database.module';
import { equipmentSchedules } from '../database/schema';
import { ROUTING, type RoutingProvider } from '../geo/routing.provider';
import { PromoService } from '../finance/promo.service';
import { SettlementService } from '../finance/settlement.service';
import { SettingsService } from '../settings/settings.service';
import { firstPaymentKopecks } from '../finance/split';
import { fitsSchedule } from './time';

export interface Interval {
  start: Date;
  end: Date;
}

interface Candidate {
  id: string;
  lat: number;
  lng: number;
}

/** Сколько ближайших по прямой кандидатов проверять маршрутизатором (экономия запросов, §9.3 плана). */
const ROUTE_CANDIDATES = 5;

const err = (code: string, message: string, status = HttpStatus.UNPROCESSABLE_ENTITY, details?: unknown) =>
  new AppException(code, message, status, details);

/** Условия подбора по способу доставки и минимуму часов (решение 10, Т-3, Т-4). */
interface MethodRules {
  /** Часы однодневного заказа; для многодневного — null (минимум проверен по дням, Т-3). */
  singleDayHours: number | null;
  minSelf: number;
  minTransported: number;
  /** Есть ли тариф за км: без него перевозимая техника не участвует (Т-4: «с учётом тарифа»). */
  transportedAllowed: boolean;
}

/**
 * Расчёт стоимости до запуска поиска (ТЗ §7, §12, §13; решение 10).
 * Работа = часы × почасовой тариф; подача = часы подачи вида (1 ч) × почасовой тариф, один раз на заказ (Т-1);
 * доставка тралом = маршрут от базы ближайшей подходящей техники × 2 × тариф за км — только если эта единица
 * перевозится (Т-1, Т-4); км — до 0,1 (Н-6); итог — до целого рубля (Н-6); тарифы — по региону объекта (Н-7, К-15).
 */
@Injectable()
export class PricingService {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(ROUTING) private readonly routing: RoutingProvider,
    private readonly catalog: CatalogService,
    private readonly settings: SettingsService,
    private readonly settlement: SettlementService,
    private readonly promo: PromoService,
  ) {}

  async quote(customerId: string, req: QuoteRequest, now: Date = new Date(), agentOrgId: string | null = null): Promise<QuoteResponse> {
    if (await this.settlement.hasOpenDebt(this.db, customerId)) {
      throw err(ERROR_CODES.DEBT_EXISTS, 'Погасите задолженность по предыдущему заказу', HttpStatus.CONFLICT);
    }
    const category = await this.assertCustomerCategory(req.categoryId);
    const region = await this.catalog.regionByPoint(req.site.lat, req.site.lng);
    if (!region) throw err(ERROR_CODES.REGION_NOT_FOUND, 'По этому адресу сервис пока не работает', HttpStatus.NOT_FOUND);

    const intervals = await this.resolveDays(req, region.timezone);
    await this.validateTiming(intervals, req.days.map((d) => d.hours), now);
    const maxShift = await this.settings.get('max_shift_hours');
    const shifts = splitIntoShifts(intervals, maxShift);
    const totalHours = req.days.reduce((s, d) => s + d.hours, 0);
    const urgentHours = await this.settings.get('urgent_threshold_hours');
    const first = intervals[0] as Interval;
    const last = intervals[intervals.length - 1] as Interval;
    const urgency = first.start.getTime() - now.getTime() < urgentHours * 3_600_000 ? 'urgent' : 'scheduled';

    const [rent, delivery] = await Promise.all([
      this.catalog.effectiveTariff(category.id, region.id, 'rent_hour', now),
      this.catalog.effectiveTariff(category.id, region.id, 'delivery_km', now),
    ]);
    if (!rent) {
      throw err(ERROR_CODES.TARIFF_NOT_FOUND, 'Для этой техники в вашем регионе ещё не задан тариф', HttpStatus.UNPROCESSABLE_ENTITY, {
        missing: ['rent_hour'],
      });
    }

    const multiDay = req.days.length > 1;
    const rules: MethodRules = {
      singleDayHours: multiDay ? null : totalHours,
      minSelf: category.minHoursSelf,
      minTransported: category.minHoursTransported,
      transportedAllowed: delivery !== null,
    };
    const requirementSql = await this.requirementConditions(category.id, req.requirements);
    const reference = await this.nearestAvailableUnit(category.id, req.site, intervals, requirementSql, region.timezone, now, rules);
    if (!reference) await this.explainNoUnit(category.id, req.site, intervals, requirementSql, rules);
    if (!reference) {
      throw err(ERROR_CODES.NO_EQUIPMENT_AVAILABLE, 'Сейчас нет свободной техники с такими параметрами на это время', HttpStatus.UNPROCESSABLE_ENTITY);
    }

    // Способ доставки — по ближайшей подходящей единице; фиксируется в расчёте и заказе (Т-4, Т-12).
    const method = reference.deliveryMethod;
    const minWorkHours = multiDay
      ? await this.settings.get('min_multiday_day_hours')
      : method === 'self' ? category.minHoursSelf : category.minHoursTransported;
    // Расчёт (Н-6): км до 0,1; внутренние суммы — копейки; итог — целые рубли.
    const routeKmTenths = Math.round(reference.distanceMeters / 100);
    const kmPrice = method === 'transported' ? (delivery as { priceKopecks: number }).priceKopecks : null;
    const deliveryKopecks = kmPrice === null ? 0 : Math.round((routeKmTenths * 2 * kmPrice) / 10);
    const deliveryHours = category.deliveryHours;
    const deliveryHourKopecks = deliveryHours * rent.priceKopecks;
    const rentKopecks = totalHours * rent.priceKopecks;
    const subtotal = rentKopecks + deliveryHourKopecks + deliveryKopecks;
    const total = Math.round(subtotal / 100) * 100;
    // Промокод (В-33): скидка от полной стоимости; плательщик ещё не выбран — проверка по телефону, по ИНН — при оформлении.
    const promo = req.promoCode ? await this.promo.validate(this.db, req.promoCode, customerId, null) : null;
    const discount = promo ? this.promo.discount(total, promo.percent) : 0;
    const payable = total - discount;
    // Первый платёж: физлицо — 100%, юрлицо — 50%; плательщик выбирается при оформлении (решения 07).
    const prepayment = firstPaymentKopecks(payable, 'individual', 50);
    const legalFirst = firstPaymentKopecks(payable, 'legal', await this.settings.get('prepayment_percent'));
    const ttl = await this.settings.get('quote_ttl_min');
    const expiresAt = new Date(now.getTime() + ttl * 60_000);

    const res = await this.db.execute<{ id: string }>(sql`
      INSERT INTO quotes (
        customer_id, category_id, region_id, site_point, site_address, requirements, days, shifts, total_hours, urgency,
        first_start_at, last_end_at, reference_unit_id, reference_route_km, reference_route_minutes, routing_provider,
        rent_tariff_id, delivery_tariff_id, hour_price_kopecks, km_price_kopecks,
        rent_kopecks, delivery_kopecks, subtotal_kopecks, total_kopecks, expires_at, agent_org_id, promo_code_id, discount_kopecks,
        delivery_method, delivery_hours, delivery_hour_kopecks, min_work_hours
      ) VALUES (
        ${customerId}, ${category.id}, ${region.id}, ST_SetSRID(ST_MakePoint(${req.site.lng}, ${req.site.lat}), 4326)::geography,
        ${req.site.address}, ${JSON.stringify(req.requirements)}::jsonb, ${JSON.stringify(req.days)}::jsonb, ${JSON.stringify(shifts)}::jsonb,
        ${totalHours}, ${urgency}, ${first.start.toISOString()}, ${last.end.toISOString()},
        ${reference.unitId}, ${routeKmTenths / 10}, ${Math.ceil(reference.durationSeconds / 60)}, ${reference.provider},
        ${rent.tariffId}, ${kmPrice === null ? null : (delivery?.tariffId ?? null)}, ${rent.priceKopecks}, ${kmPrice},
        ${rentKopecks}, ${deliveryKopecks}, ${subtotal}, ${total}, ${expiresAt.toISOString()}, ${agentOrgId}, ${promo?.id ?? null}, ${discount},
        ${method}, ${deliveryHours}, ${deliveryHourKopecks}, ${minWorkHours}
      ) RETURNING id`);
    const id = res.rows[0]?.id;
    if (!id) throw new Error('Расчёт не сохранён');

    return {
      id, expiresAt: expiresAt.toISOString(), urgency, region: { id: region.id, name: region.name }, totalHours, shifts,
      hourPriceKopecks: rent.priceKopecks, kmPriceKopecks: kmPrice, deliveryKm: kmPrice === null ? 0 : routeKmTenths / 10,
      deliveryMethod: method, deliveryHours, deliveryHourKopecks, minWorkHours,
      rentKopecks, deliveryKopecks, totalKopecks: total, discountKopecks: discount, payableKopecks: payable, prepaymentKopecks: prepayment, legalFirstPaymentKopecks: legalFirst,
    };
  }

  // ── Внутреннее ────────────────────────────────────────────────────────────

  private async assertCustomerCategory(id: string) {
    const chain = await this.catalog.ancestors(id);
    const cat = chain[0];
    if (!cat || chain.some((c) => c.archivedAt !== null || !c.visibleToCustomers)) {
      throw err(ERROR_CODES.NOT_FOUND, 'Категория недоступна', HttpStatus.NOT_FOUND);
    }
    if (!(await this.catalog.isLeaf(id))) throw err(ERROR_CODES.CATEGORY_NOT_LEAF, 'Выберите конкретный вид техники', HttpStatus.BAD_REQUEST);
    return cat;
  }

  /** Местные дата и время дней заказа → моменты UTC (часовой пояс региона объекта). */
  private async resolveDays(req: QuoteRequest, timeZone: string): Promise<Interval[]> {
    const dates = req.days.map((d) => d.date);
    if (new Set(dates).size !== dates.length) throw err(ERROR_CODES.INVALID_SCHEDULE, 'Каждый день можно выбрать один раз', HttpStatus.BAD_REQUEST);
    const res = await this.db.execute<{ i: number; start_at: Date }>(sql`
      SELECT i, ((d->>'date')::date + (d->>'startTime')::time) AT TIME ZONE ${timeZone} AS start_at
      FROM jsonb_array_elements(${JSON.stringify(req.days)}::jsonb) WITH ORDINALITY AS t(d, i)`);
    const intervals = res.rows
      .map((r) => {
        const day = req.days[Number(r.i) - 1] as { hours: number };
        const start = new Date(r.start_at);
        return { start, end: new Date(start.getTime() + day.hours * 3_600_000) };
      })
      .sort((a, b) => a.start.getTime() - b.start.getTime());
    for (let i = 1; i < intervals.length; i++) {
      if ((intervals[i] as Interval).start < (intervals[i - 1] as Interval).end) {
        throw err(ERROR_CODES.INVALID_SCHEDULE, 'Рабочие периоды разных дней пересекаются', HttpStatus.BAD_REQUEST);
      }
    }
    return intervals;
  }

  private async validateTiming(intervals: Interval[], hours: number[], now: Date): Promise<void> {
    const [minMultiday, step, leadMin, horizonDays] = await Promise.all([
      this.settings.get('min_multiday_day_hours'),
      this.settings.get('order_hour_step'),
      this.settings.get('min_lead_time_min'),
      this.settings.get('max_booking_horizon_days'),
    ]);
    // Многодневный заказ — минимум 8 часов каждый календарный день у всех видов (Т-3).
    // Минимум однодневного заказа зависит от вида и способа доставки единицы и проверяется при подборе (Т-3, Т-4).
    if (hours.length > 1 && hours.some((h) => h < minMultiday)) {
      throw err(ERROR_CODES.BELOW_MIN_HOURS, `В многодневном заказе каждый день — не меньше ${minMultiday} ч`, HttpStatus.BAD_REQUEST, { minHours: minMultiday });
    }
    if (hours.some((h) => h % step !== 0)) throw err(ERROR_CODES.INVALID_SCHEDULE, `Длительность кратна ${step} ч`, HttpStatus.BAD_REQUEST);
    const first = intervals[0] as Interval;
    if (first.start.getTime() < now.getTime() + leadMin * 60_000) {
      throw err(ERROR_CODES.INVALID_SCHEDULE, `Начало работ — не раньше чем через ${leadMin} мин`, HttpStatus.BAD_REQUEST);
    }
    const lastStart = (intervals[intervals.length - 1] as Interval).start;
    if (lastStart.getTime() > now.getTime() + horizonDays * 86_400_000) {
      throw err(ERROR_CODES.INVALID_SCHEDULE, `Заказ можно оформить не более чем за ${horizonDays} дней`, HttpStatus.BAD_REQUEST);
    }
  }

  /** Требования заказчика к характеристикам → условия SQL. Допускаются только характеристики с флагом «фильтр». */
  private async requirementConditions(categoryId: string, reqs: Record<string, RequirementValue>): Promise<SQL[]> {
    const defs = await this.catalog.effectiveAttributes(categoryId);
    const conds: SQL[] = [];
    const errors: { key: string; message: string }[] = [];
    for (const [key, value] of Object.entries(reqs)) {
      const d = defs.find((x) => x.key === key && x.filterable);
      if (!d) {
        errors.push({ key, message: 'по этой характеристике нельзя выбирать' });
        continue;
      }
      if ((d.type === 'number' || d.type === 'integer') && typeof value === 'object') {
        conds.push(sql`(u.attributes->>${key})::numeric >= ${value.min}`);
      } else if (d.type === 'boolean' && typeof value === 'boolean') {
        conds.push(sql`(u.attributes->${key}) = ${JSON.stringify(value)}::jsonb`);
      } else if (d.type === 'enum' && typeof value === 'string' && d.options?.includes(value)) {
        conds.push(sql`(u.attributes->>${key}) = ${value}`);
      } else if (d.type === 'multi_enum' && typeof value === 'string' && d.options?.includes(value)) {
        conds.push(sql`(u.attributes->${key}) ? ${value}`);
      } else {
        errors.push({ key, message: 'неподходящее значение' });
      }
    }
    if (errors.length) throw err(ERROR_CODES.INVALID_ATTRIBUTES, 'Проверьте выбранные характеристики', HttpStatus.BAD_REQUEST, errors);
    return conds;
  }

  /**
   * Ближайшая подходящая свободная техника на линии (Н-1): категория, характеристики, радиус (Н-17),
   * проверенная техника подтверждённой компании, нет пересечений с бронями, укладывается в расписание (В-12),
   * успевает доехать к началу с учётом дороги (Л-4). Из ближайших по прямой выбирается минимальный маршрут.
   */
  private async nearestAvailableUnit(
    categoryId: string,
    site: { lat: number; lng: number },
    intervals: Interval[],
    requirements: SQL[],
    timeZone: string,
    now: Date,
    rules: MethodRules,
  ): Promise<{ unitId: string; distanceMeters: number; durationSeconds: number; provider: string; deliveryMethod: 'self' | 'transported' } | null> {
    const res = await this.db.execute<{ id: string; lat: number; lng: number; delivery_method: 'self' | 'transported' }>(sql`
      ${await this.candidateQuery(categoryId, site, intervals, [...requirements, ...methodConditions(rules)])}
      LIMIT 30`);
    const candidates: (Candidate & { method: 'self' | 'transported' })[] = res.rows.map((r) => ({
      id: r.id, lat: Number(r.lat), lng: Number(r.lng), method: r.delivery_method,
    }));
    if (candidates.length === 0) return null;

    const schedules = await this.db
      .select()
      .from(equipmentSchedules)
      .where(inArray(equipmentSchedules.unitId, candidates.map((c) => c.id)));
    const available = candidates.filter((c) => {
      const sch = schedules
        .filter((s) => s.unitId === c.id)
        .map((s) => ({ weekday: s.weekday, start: s.startTime.slice(0, 5), end: s.endTime.slice(0, 5) }));
      return intervals.every((i) => fitsSchedule(i.start, i.end, sch, timeZone));
    });

    const first = intervals[0] as Interval;
    let best: { unitId: string; distanceMeters: number; durationSeconds: number; provider: string; deliveryMethod: 'self' | 'transported' } | null = null;
    for (const c of available.slice(0, ROUTE_CANDIDATES)) {
      const r = await this.routing.route({ lat: c.lat, lng: c.lng }, site, now);
      if (now.getTime() + r.durationSeconds * 1000 > first.start.getTime()) continue; // не успевает к началу (Л-4)
      if (!best || r.distanceMeters < best.distanceMeters) best = { unitId: c.id, ...r, deliveryMethod: c.method };
    }
    return best;
  }

  /** Свободная подходящая техника на линии: категория, радиус, характеристики, нет пересечений с бронями. */
  private async candidateQuery(categoryId: string, site: { lat: number; lng: number }, intervals: Interval[], conditions: SQL[]): Promise<SQL> {
    const maxKm = await this.settings.get('search_radius_max_km');
    const sitePoint = sql`ST_SetSRID(ST_MakePoint(${site.lng}, ${site.lat}), 4326)::geography`;
    const noOverlap = reservationPeriods(intervals).map(
      (i) => sql`NOT EXISTS (SELECT 1 FROM unit_bookings b WHERE b.unit_id = u.id AND b.status = 'active'
        AND b.period && tstzrange(${i.start.toISOString()}, ${i.end.toISOString()}))`,
    );
    return sql`
      SELECT u.id, ST_Y(u.base_point::geometry) AS lat, ST_X(u.base_point::geometry) AS lng, u.delivery_method
      FROM equipment_units u JOIN organizations o ON o.id = u.org_id AND o.status = 'verified'
      WHERE u.category_id = ${categoryId} AND u.is_online AND u.verification_status = 'approved' AND u.archived_at IS NULL
        AND ST_DWithin(u.base_point, ${sitePoint},
              (CASE WHEN u.allow_beyond_radius THEN ${maxKm} ELSE LEAST(u.work_radius_km, ${maxKm}) END) * 1000)
        ${sql.join([...conditions, ...noOverlap].map((c) => sql` AND ${c}`), sql``)}
      ORDER BY ST_Distance(u.base_point, ${sitePoint})`;
  }

  /**
   * Подходящей техники нет: если она есть, но не проходит только по минимуму часов или по тарифу доставки —
   * заказчик видит понятную причину (Т-3: «Минимальная продолжительность аренды этой техники — 8 ч»).
   */
  private async explainNoUnit(categoryId: string, site: { lat: number; lng: number }, intervals: Interval[], requirements: SQL[], rules: MethodRules): Promise<void> {
    const res = await this.db.execute<{ delivery_method: 'self' | 'transported' }>(sql`
      SELECT DISTINCT c.delivery_method FROM (${await this.candidateQuery(categoryId, site, intervals, requirements)}) c`);
    const methods = res.rows.map((r) => r.delivery_method);
    if (methods.length === 0) return;
    const hours = rules.singleDayHours;
    const fitsMin = (m: 'self' | 'transported') => hours === null || (m === 'self' ? rules.minSelf : rules.minTransported) <= hours;
    const tariffOk = (m: 'self' | 'transported') => m === 'self' || rules.transportedAllowed;
    // Есть единица, которой хватает часов, но не задан тариф за км — проблема в тарифе, не в часах.
    if (methods.some((m) => fitsMin(m) && !tariffOk(m))) {
      throw err(ERROR_CODES.TARIFF_NOT_FOUND, 'Для этой техники в вашем регионе ещё не задан тариф доставки', HttpStatus.UNPROCESSABLE_ENTITY, {
        missing: ['delivery_km'],
      });
    }
    const mins = methods.filter((m) => !fitsMin(m)).map((m) => (m === 'self' ? rules.minSelf : rules.minTransported));
    if (mins.length > 0) {
      const min = Math.min(...mins);
      throw err(ERROR_CODES.BELOW_MIN_HOURS, `Минимальная продолжительность аренды этой техники — ${min} ч`, HttpStatus.UNPROCESSABLE_ENTITY, { minHours: min });
    }
  }

  async getQuote(customerId: string, id: string) {
    const res = await this.db.execute(sql`SELECT * FROM quotes WHERE id = ${id} AND customer_id = ${customerId}`);
    const row = res.rows[0];
    if (!row) throw err(ERROR_CODES.NOT_FOUND, 'Расчёт не найден', HttpStatus.NOT_FOUND);
    return row;
  }
}

/** Условия SQL для единицы `u`: минимум однодневного заказа по способу доставки и наличие тарифа за км (Т-3, Т-4). */
export function methodConditions(rules: MethodRules): SQL[] {
  const conds: SQL[] = [];
  if (!rules.transportedAllowed) conds.push(sql`u.delivery_method = 'self'`);
  if (rules.singleDayHours !== null) {
    conds.push(sql`(CASE WHEN u.delivery_method = 'self' THEN ${rules.minSelf}::int ELSE ${rules.minTransported}::int END) <= ${rules.singleDayHours}`);
  }
  return conds;
}

/** Делит рабочие периоды на смены машинистов не длиннее maxShift часов, от максимума: 12 = 10 + 2 (Т-5). */
export function splitIntoShifts(intervals: Interval[], maxShiftHours: number): QuoteShift[] {
  const shifts: QuoteShift[] = [];
  for (const i of intervals) {
    let start = i.start.getTime();
    const end = i.end.getTime();
    while (start < end) {
      const stop = Math.min(start + maxShiftHours * 3_600_000, end);
      shifts.push({ start: new Date(start).toISOString(), end: new Date(stop).toISOString(), hours: (stop - start) / 3_600_000 });
      start = stop;
    }
  }
  return shifts;
}

/**
 * Период резервирования техники: весь заказ от начала первой смены до конца последней,
 * включая ночи и перерывы между сменами (М-2, С-22).
 */
export function reservationPeriods(intervals: Interval[]): Interval[] {
  if (intervals.length === 0) return [];
  const start = Math.min(...intervals.map((i) => i.start.getTime()));
  const end = Math.max(...intervals.map((i) => i.end.getTime()));
  return [{ start: new Date(start), end: new Date(end) }];
}
