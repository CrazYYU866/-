import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type Redis from 'ioredis';
import type { Pool } from 'pg';
import { createApp } from '../src/app.factory';
import { JobsService } from '../src/jobs/jobs.service';
import { REDIS } from '../src/redis/redis.module';
import { resetTestDatabase } from './db';
import { innLegal, ogrnLegal, TestClient } from './helpers';

/**
 * Решение 10: тарифная модель (docs/testing/TARIFF_MODEL_TESTS.md).
 * Почасовые тарифы — стартовая таблица (docs/TARIFFS.md); тариф за км — тестовое значение 100 ₽/км (как демо).
 */
const ZONE = { type: 'Polygon', coordinates: [[[36.8, 55.1], [38.5, 55.1], [38.5, 56.4], [36.8, 56.4], [36.8, 55.1]]] };
const SITE = { lat: 55.7558, lng: 37.6173, address: 'Москва, Красная площадь' };
/** База, от которой маршрут тестового маршрутизатора (прямая × 1,3) до объекта — ровно `km` км. */
const atRoute = (km: number) => ({ lat: SITE.lat + ((km / 1.3) / 6371) * (180 / Math.PI), lng: SITE.lng });
const mskDate = (days: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow' }).format(new Date(Date.now() + days * 86_400_000));
const day = (hours: number, offset = 2, start = '07:00') => ({ date: mskDate(offset), startTime: start, hours });
const RUB = 100;

describe('Решение 10: тарифная модель', () => {
  let app: INestApplication;
  let pool: Pool;
  let redis: Redis;
  let t: TestClient;
  let jobs: JobsService;
  let seq = 0;
  let innSeq = 31000;
  const cats: Record<string, string> = {};
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const inOrg = (token: string, orgId: string) => ({ ...bearer(token), 'X-Org-Id': orgId });
  const phone = () => `+7916800${String(++seq).padStart(4, '0')}`;
  const ev = (status: string) => ({ clientEventId: randomUUID(), status, recordedAt: new Date().toISOString() });
  const devPay = async (url: string) => t.http().post(`/api/v1/dev/payments/${url.split('/').pop()}/succeed`).expect(200);

  type Company = { orgId: string; owner: string; ownerId: string; operators: { token: string; memberId: string; userId: string }[] };

  async function company(operators = 1): Promise<Company> {
    const owner = await t.login(phone());
    const o = (await t.http().post('/api/v1/partner/organizations').set(bearer(owner.token)).send({
      kind: 'partner', legalForm: 'llc', name: `ООО Тариф ${innSeq}`, representativeName: 'Иванов И.И.', inn: innLegal(innSeq), ogrn: ogrnLegal(innSeq++),
      legalAddress: 'Москва, 1', email: 'a@b.ru', contactPhone: '+79160000099',
    }).expect(201)).body;
    await pool.query("UPDATE organizations SET status = 'verified' WHERE id = $1", [o.id]);
    const ops: Company['operators'] = [];
    for (let i = 0; i < operators; i++) {
      const p = phone();
      await t.http().post('/api/v1/partner/members').set(inOrg(owner.token, o.id)).send({ phone: p, role: 'operator' }).expect(201);
      const op = await t.login(p);
      const inv = (await t.http().get('/api/v1/partner/invitations').set(bearer(op.token))).body;
      await t.http().post(`/api/v1/partner/invitations/${inv[0].memberId}/accept`).set(bearer(op.token)).expect(204);
      await pool.query("UPDATE organization_members SET operator_verification = 'approved' WHERE id = $1", [inv[0].memberId]);
      ops.push({ token: op.token, memberId: inv[0].memberId, userId: op.userId });
    }
    await redis.flushdb();
    return { orgId: o.id, owner: owner.token, ownerId: owner.userId, operators: ops };
  }

  async function unit(c: Company, slug: string, method: 'self' | 'transported', km: number, attrs: Record<string, unknown> = { operating_weight: 3 }) {
    const base = atRoute(km);
    const res = await pool.query(
      `INSERT INTO equipment_units (org_id, category_id, brand, model, year, attributes, base_point, base_address, work_radius_km, allow_beyond_radius,
         is_online, verification_status, created_by, delivery_method)
       VALUES ($1, $2, 'ТЕСТ', $3, 2021, $4, ST_SetSRID(ST_MakePoint($5, $6), 4326)::geography, 'База', 150, true, true, 'approved', $7, $8) RETURNING id`,
      [c.orgId, cats[slug], `${slug}-${method}`, JSON.stringify(attrs), base.lng, base.lat, c.ownerId, method]);
    return res.rows[0].id as string;
  }

  let client: { token: string; userId: string };
  const quote = (slug: string, days: unknown[], token = client.token) =>
    t.http().post('/api/v1/client/quotes').set(bearer(token)).send({ categoryId: cats[slug], site: SITE, days });

  async function placeOrder(slug: string, days: unknown[]) {
    const q = await quote(slug, days).expect(201);
    const o = await t.http().post('/api/v1/client/orders').set(bearer(client.token)).send({ quoteId: q.body.id, payer: { kind: 'individual' } }).expect(201);
    await jobs.runDue();
    return { id: o.body.id as string, quote: q.body };
  }
  const pendingOffer = async (orderId: string) =>
    (await pool.query("SELECT id, org_id, unit_id FROM order_offers WHERE order_id = $1 AND status = 'pending'", [orderId])).rows[0] as { id: string; org_id: string; unit_id: string } | undefined;
  const orderRow = async (id: string) => (await pool.query('SELECT * FROM orders WHERE id = $1', [id])).rows[0];

  async function acceptPayStart(c: Company, orderId: string) {
    const offer = await pendingOffer(orderId);
    expect(offer?.org_id).toBe(c.orgId);
    await t.http().post(`/api/v1/partner/offers/${offer?.id}/accept`).set(inOrg(c.owner, c.orgId)).expect(204);
    await devPay((await t.http().post(`/api/v1/client/orders/${orderId}/payments`).set(bearer(client.token)).expect(201)).body.confirmationUrl);
    const op = c.operators[0] as Company['operators'][number];
    await t.http().post(`/api/v1/partner/orders/${orderId}/assign-operator`).set(inOrg(c.owner, c.orgId)).send({ memberId: op.memberId }).expect(204);
    await t.http().post(`/api/v1/partner/operator/orders/${orderId}/status-events`).set(inOrg(op.token, c.orgId))
      .send({ events: [ev('en_route'), ev('arrived'), ev('in_progress')] }).expect(200);
    return op;
  }

  beforeAll(async () => {
    pool = await resetTestDatabase();
    app = await createApp();
    await app.init();
    redis = app.get(REDIS);
    jobs = app.get(JobsService);
    t = new TestClient(app);
    const moscow = (await pool.query("SELECT id FROM regions WHERE code = 'moscow'")).rows[0].id;
    for (const r of (await pool.query('SELECT id, slug FROM equipment_categories')).rows) cats[r.slug] = r.id;
    await pool.query("INSERT INTO service_zones (region_id, name, area) VALUES ($1, 'тест', ST_Multi(ST_GeomFromGeoJSON($2))::geography)", [moscow, JSON.stringify(ZONE)]);
    for (const slug of ['mini_excavator', 'mini_loader', 'crawler_excavator', 'backhoe_loader']) {
      await pool.query("INSERT INTO tariffs (category_id, region_id, kind, price_kopecks, valid_from, reason) VALUES ($1, $2, 'delivery_km', 10000, now() - interval '1 day', 'тест')", [cats[slug], moscow]);
    }
    client = await t.login('+79168000000', 'client');
  });
  beforeEach(async () => {
    await redis.flushdb();
    await pool.query("UPDATE scheduled_jobs SET status = 'cancelled' WHERE status = 'pending'; UPDATE equipment_units SET is_online = false;");
  });
  afterAll(async () => {
    await app.close();
    await pool.end();
  });

  describe('миграция: значения по умолчанию видов техники (Т-2, Т-3, Т-8, Т-10)', () => {
    it('способы по умолчанию, минимумы и часы подачи; трал — «с тягачом и водителем»', async () => {
      const rows = (await pool.query(`SELECT slug, name, default_delivery_method AS m, min_hours_self AS s, min_hours_transported AS tr, delivery_hours AS d
        FROM equipment_categories WHERE slug IN ('mini_excavator','crawler_excavator','mini_loader','bulldozer_upto_20','bulldozer_over_20','road_roller','soil_roller','backhoe_loader','lowbed_trailer','crane_upto_25')`)).rows;
      const by = Object.fromEntries(rows.map((r) => [r.slug, r]));
      for (const slug of ['mini_excavator', 'crawler_excavator', 'mini_loader', 'bulldozer_upto_20', 'bulldozer_over_20', 'road_roller', 'soil_roller']) {
        expect(by[slug].m).toBe('transported');
      }
      for (const slug of ['backhoe_loader', 'lowbed_trailer', 'crane_upto_25']) expect(by[slug].m).toBe('self');
      expect(by['mini_excavator']).toMatchObject({ s: 4, tr: 4, d: 1 });
      expect(by['mini_loader']).toMatchObject({ s: 4, tr: 8, d: 1 });
      expect(by['crawler_excavator']).toMatchObject({ s: 4, tr: 8, d: 1 });
      expect(by['lowbed_trailer']).toMatchObject({ name: 'Трал (с тягачом и водителем)', m: 'self', s: 4, d: 1 });
      const transported = (await pool.query("SELECT count(*)::int AS n FROM equipment_categories WHERE default_delivery_method = 'transported'")).rows[0].n;
      expect(transported).toBe(7);
    });

    it('миграции не создают тарифы доставки (100 ₽/км — только демо, Т-9)', async () => {
      const n = (await pool.query("SELECT count(*)::int AS n FROM tariffs WHERE kind = 'delivery_km' AND reason IS DISTINCT FROM 'тест'")).rows[0].n;
      expect(n).toBe(0);
    });
  });

  describe('эталонные расчёты П-1…П-14 (Т-1, Т-3, Т-5)', () => {
    let c: Company;
    beforeAll(async () => {
      c = await company(1);
    });
    beforeEach(async () => {
      await pool.query('UPDATE equipment_units SET archived_at = now() WHERE archived_at IS NULL');
    });
    const total = (res: { body: { totalKopecks: number } }) => res.body.totalKopecks / RUB;

    it('П-1: мини-экскаватор перевозится, 4 ч, 20 км — 16 500 ₽', async () => {
      await unit(c, 'mini_excavator', 'transported', 20);
      const res = await quote('mini_excavator', [day(4)]).expect(201);
      expect(res.body).toMatchObject({ deliveryMethod: 'transported', deliveryKm: 20, rentKopecks: 1_000_000, deliveryHourKopecks: 250_000, deliveryKopecks: 400_000, minWorkHours: 4 });
      expect(total(res)).toBe(16_500);
    });

    it('П-2: мини-экскаватор своим ходом, 4 ч — 12 500 ₽, км не влияют', async () => {
      await unit(c, 'mini_excavator', 'self', 20);
      const res = await quote('mini_excavator', [day(4)]).expect(201);
      expect(res.body).toMatchObject({ deliveryMethod: 'self', deliveryKm: 0, kmPriceKopecks: null, deliveryKopecks: 0, deliveryHourKopecks: 250_000 });
      expect(total(res)).toBe(12_500);
    });

    it('П-3: мини-экскаватор 3 ч — не принимается, минимум 4 ч', async () => {
      await unit(c, 'mini_excavator', 'transported', 20);
      await unit(c, 'mini_excavator', 'self', 25);
      const res = await quote('mini_excavator', [day(3)]).expect(422);
      expect(res.body).toMatchObject({ code: 'BELOW_MIN_HOURS', message: 'Минимальная продолжительность аренды этой техники — 4 ч', details: { minHours: 4 } });
    });

    it('П-4 и П-5: мини-погрузчик перевозится — 8 ч принят (26 500 ₽), 5 ч — минимум 8 ч', async () => {
      await unit(c, 'mini_loader', 'transported', 20);
      expect(total(await quote('mini_loader', [day(8)]).expect(201))).toBe(26_500);
      const short = await quote('mini_loader', [day(5)]).expect(422);
      expect(short.body).toMatchObject({ code: 'BELOW_MIN_HOURS', message: 'Минимальная продолжительность аренды этой техники — 8 ч' });
    });

    it('П-6, П-7: гусеничный экскаватор 8 ч — 33 000 ₽; 12 ч — смены 10 + 2, 45 000 ₽', async () => {
      await unit(c, 'crawler_excavator', 'transported', 30, { operating_weight: 20 });
      expect(total(await quote('crawler_excavator', [day(8)]).expect(201))).toBe(33_000);
      const long = await quote('crawler_excavator', [day(12, 2, '06:00')]).expect(201);
      expect(long.body.shifts.map((s: { hours: number }) => s.hours)).toEqual([10, 2]);
      expect(total(long)).toBe(45_000);
    });

    it('П-8, П-9: экскаватор-погрузчик своим ходом 4 ч, 30 км — 15 000 ₽; 3 ч — минимум 4 ч', async () => {
      await unit(c, 'backhoe_loader', 'self', 30);
      const res = await quote('backhoe_loader', [day(4)]).expect(201);
      expect(res.body.deliveryKopecks).toBe(0);
      expect(total(res)).toBe(15_000);
      expect((await quote('backhoe_loader', [day(3)]).expect(422)).body.code).toBe('BELOW_MIN_HOURS');
    });

    it('П-10: трал (с тягачом и водителем) 4 ч — 25 000 ₽, без тарифа за км', async () => {
      await unit(c, 'lowbed_trailer', 'self', 15, {});
      const res = await quote('lowbed_trailer', [day(4)]).expect(201);
      expect(res.body).toMatchObject({ deliveryMethod: 'self', deliveryKopecks: 0 });
      expect(total(res)).toBe(25_000);
    });

    it('П-11, П-12: многодневные — подача и доставка один раз (81 000 ₽ и 46 500 ₽)', async () => {
      await unit(c, 'crawler_excavator', 'transported', 30, { operating_weight: 20 });
      const three = await quote('crawler_excavator', [day(8, 3), day(8, 4), day(8, 5)]).expect(201);
      expect(three.body.shifts.map((s: { hours: number }) => s.hours)).toEqual([8, 8, 8]);
      expect(three.body).toMatchObject({ minWorkHours: 8, deliveryHourKopecks: 300_000, deliveryKopecks: 600_000 });
      expect(total(three)).toBe(81_000);
      await unit(c, 'mini_excavator', 'transported', 20);
      expect(total(await quote('mini_excavator', [day(8, 3), day(8, 4)]).expect(201))).toBe(46_500);
    });

    it('П-13: многодневный мини-экскаватор 2 × 4 ч — от 8 ч в каждый день', async () => {
      await unit(c, 'mini_excavator', 'self', 20);
      const res = await quote('mini_excavator', [day(4, 3), day(4, 4)]).expect(400);
      expect(res.body).toMatchObject({ code: 'BELOW_MIN_HOURS', details: { minHours: 8 } });
    });

    it('П-14: автокран своим ходом 13 ч — 10 + 3, 49 000 ₽; 21 ч — 10 + 10 + 1', async () => {
      await unit(c, 'crane_upto_25', 'self', 12, {});
      const res = await quote('crane_upto_25', [day(13, 2, '06:00')]).expect(201);
      expect(res.body.shifts.map((s: { hours: number }) => s.hours)).toEqual([10, 3]);
      expect(total(res)).toBe(49_000);
      const long = await quote('crane_upto_25', [day(21, 3, '01:00')]).expect(201);
      expect(long.body.shifts.map((s: { hours: number }) => s.hours)).toEqual([10, 10, 1]);
    });
  });

  describe('подбор по способу доставки (Т-4)', () => {
    beforeEach(async () => {
      await pool.query('UPDATE equipment_units SET archived_at = now() WHERE archived_at IS NULL');
    });

    it('заказ 5 ч: перевозимые единицы (кроме мини-экскаватора) не участвуют; цена — по ближайшей подходящей', async () => {
      const c = await company(1);
      await unit(c, 'crawler_excavator', 'transported', 5, { operating_weight: 20 });
      const self = await unit(c, 'crawler_excavator', 'self', 40, { operating_weight: 20 });
      const res = await quote('crawler_excavator', [day(5)]).expect(201);
      expect(res.body.deliveryMethod).toBe('self');
      const q = await pool.query('SELECT reference_unit_id, delivery_method, min_work_hours FROM quotes WHERE id = $1', [res.body.id]);
      expect(q.rows[0]).toMatchObject({ reference_unit_id: self, delivery_method: 'self', min_work_hours: 4 });
      // 8 ч — ближайшая (перевозимая) единица.
      expect((await quote('crawler_excavator', [day(8)]).expect(201)).body.deliveryMethod).toBe('transported');
    });

    it('рассчитано «своим ходом» — предложение не уходит перевозимой технике; рассчитано с доставкой — не уходит технике своим ходом', async () => {
      const near = await company(1);
      const far = await company(1);
      await unit(near, 'backhoe_loader', 'self', 10);
      await unit(far, 'backhoe_loader', 'transported', 3);
      // Ближайшая — перевозимая: цена с доставкой; затем перевозимая уходит с линии — заказ не предлагается технике своим ходом.
      const { id } = await placeOrder('backhoe_loader', [day(8)]);
      expect((await orderRow(id)).delivery_method).toBe('transported');
      expect((await pendingOffer(id))?.org_id).toBe(far.orgId);
      await t.http().post(`/api/v1/partner/offers/${(await pendingOffer(id))?.id}/skip`).set(inOrg(far.owner, far.orgId)).expect(204);
      await jobs.runDue();
      expect(await pendingOffer(id)).toBeUndefined();

      await pool.query('UPDATE equipment_units SET is_online = false WHERE org_id = $1', [far.orgId]);
      const second = await placeOrder('backhoe_loader', [day(8, 4)]);
      expect((await orderRow(second.id)).delivery_method).toBe('self');
      expect((await pendingOffer(second.id))?.org_id).toBe(near.orgId);
    });

    it('замена техники — только единицей того же способа; цена заказчика не меняется, доставка исполнителя своим ходом — 0', async () => {
      const c = await company(1);
      await unit(c, 'backhoe_loader', 'self', 10);
      const other = await unit(c, 'backhoe_loader', 'transported', 50);
      await pool.query('UPDATE equipment_units SET is_online = false WHERE id = $1', [other]);
      const sameMethod = await unit(c, 'backhoe_loader', 'self', 60);
      await pool.query('UPDATE equipment_units SET is_online = false WHERE id = $1', [sameMethod]);
      const { id } = await placeOrder('backhoe_loader', [day(8)]);
      const offer = await pendingOffer(id);
      await t.http().post(`/api/v1/partner/offers/${offer?.id}/accept`).set(inOrg(c.owner, c.orgId)).expect(204);
      const before = await orderRow(id);
      expect(Number(before.partner_delivery_kopecks)).toBe(0);
      const list = (await t.http().get(`/api/v1/partner/orders/${id}/replacement-units`).set(inOrg(c.owner, c.orgId)).expect(200)).body;
      expect(list.map((u: { id: string }) => u.id)).toEqual([sameMethod]);
      const bad = await t.http().post(`/api/v1/partner/orders/${id}/replace-unit`).set(inOrg(c.owner, c.orgId)).send({ unitId: other }).expect(400);
      expect(bad.body.code).toBe('VALIDATION_FAILED');
      await t.http().post(`/api/v1/partner/orders/${id}/replace-unit`).set(inOrg(c.owner, c.orgId)).send({ unitId: sameMethod }).expect(204);
      const after = await orderRow(id);
      expect(after.total_kopecks).toBe(before.total_kopecks);
      expect(Number(after.partner_delivery_kopecks)).toBe(0);
    });

    it('Ф-2 только у перевозимой техники: доставка исполнителя — по его базе, цена заказчика фиксирована', async () => {
      const c = await company(1);
      await unit(c, 'crawler_excavator', 'transported', 30, { operating_weight: 20 });
      const { id } = await placeOrder('crawler_excavator', [day(8)]);
      // Ближайшая на момент расчёта ушла, предложение получила другая единица — 35 км.
      await pool.query('UPDATE equipment_units SET is_online = false WHERE org_id = $1', [c.orgId]);
      await pool.query("UPDATE order_offers SET status = 'skipped' WHERE order_id = $1 AND status = 'pending'", [id]);
      await pool.query("UPDATE orders SET status = 'searching' WHERE id = $1", [id]);
      const d = await company(1);
      await unit(d, 'crawler_excavator', 'transported', 35, { operating_weight: 20 });
      await jobs.schedule('search_tick', { orderId: id }, new Date(), { dedupeKey: `order:${id}:tick` });
      await jobs.runDue();
      const offer = await pendingOffer(id);
      expect(offer?.org_id).toBe(d.orgId);
      await t.http().post(`/api/v1/partner/offers/${offer?.id}/accept`).set(inOrg(d.owner, d.orgId)).expect(204);
      const o = await orderRow(id);
      expect(Number(o.total_kopecks)).toBe(3_300_000);
      expect(Number(o.customer_delivery_kopecks)).toBe(600_000);
      expect(Number(o.partner_delivery_kopecks)).toBe(700_000);
    });
  });

  describe('повторная модерация и защита принятия (Т-2.1, Т-2.2)', () => {
    beforeEach(async () => {
      await pool.query('UPDATE equipment_units SET archived_at = now() WHERE archived_at IS NULL');
    });

    it('новая единица получает способ вида; смена способа у проверенной — снятие с линии, повторная проверка, запись в истории', async () => {
      const c = await company(1);
      const created = await t.http().post('/api/v1/partner/equipment').set(inOrg(c.owner, c.orgId)).send({
        categoryId: cats['mini_loader'], brand: 'Bobcat', model: 'S70', year: 2021, attributes: { load_capacity: 0.9 },
        base: { ...atRoute(10), address: 'Москва, база 1' }, workRadiusKm: 100,
      }).expect(201);
      expect(created.body.deliveryMethod).toBe('transported');
      const selfDefault = await t.http().post('/api/v1/partner/equipment').set(inOrg(c.owner, c.orgId)).send({
        categoryId: cats['backhoe_loader'], brand: 'JCB', model: '3CX', year: 2021, attributes: { operating_weight: 8 },
        base: { ...atRoute(10), address: 'Москва, база 1' }, workRadiusKm: 100,
      }).expect(201);
      expect(selfDefault.body.deliveryMethod).toBe('self');
      const explicit = await t.http().post('/api/v1/partner/equipment').set(inOrg(c.owner, c.orgId)).send({
        categoryId: cats['mini_excavator'], brand: 'JCB', model: '8030', year: 2021, attributes: { operating_weight: 3 },
        base: { ...atRoute(10), address: 'Москва, база 1' }, workRadiusKm: 100, deliveryMethod: 'self',
      }).expect(201);
      expect(explicit.body.deliveryMethod).toBe('self');

      const id = await unit(c, 'mini_excavator', 'transported', 10);
      const res = await t.http().patch(`/api/v1/partner/equipment/${id}`).set(inOrg(c.owner, c.orgId)).send({ deliveryMethod: 'self' }).expect(200);
      expect(res.body).toMatchObject({ deliveryMethod: 'self', isOnline: false, verificationStatus: 'pending' });
      const h = await pool.query("SELECT to_status, reason FROM equipment_unit_status_history WHERE unit_id = $1 ORDER BY created_at DESC LIMIT 1", [id]);
      expect(h.rows[0]).toMatchObject({ to_status: 'pending', reason: 'Изменён способ доставки техники' });
      // На проверке — вывести на линию нельзя, в расчёт не попадает.
      expect((await t.http().post(`/api/v1/partner/equipment/${id}/online`).set(inOrg(c.owner, c.orgId)).expect(409)).body.code).toBe('UNIT_NOT_APPROVED');
      expect((await quote('mini_excavator', [day(4)]).expect(422)).body.code).toBe('NO_EQUIPMENT_AVAILABLE');
      // Изменение радиуса — без повторной проверки (С-10).
      await pool.query("UPDATE equipment_units SET verification_status = 'approved' WHERE id = $1", [id]);
      const radius = await t.http().patch(`/api/v1/partner/equipment/${id}`).set(inOrg(c.owner, c.orgId)).send({ workRadiusKm: 120 }).expect(200);
      expect(radius.body.verificationStatus).toBe('approved');
      // После одобрения исполнитель снова выводит единицу на линию.
      await t.http().post(`/api/v1/partner/equipment/${id}/online`).set(inOrg(c.owner, c.orgId)).expect(200);
    });

    const offerFor = async () => {
      // Прошлые заказы не должны перехватывать новую единицу (С-37: одно открытое предложение на единицу).
      await pool.query(`UPDATE order_offers SET status = 'expired' WHERE status = 'pending';
        UPDATE orders SET status = 'cancelled' WHERE status IN ('searching', 'offered');
        UPDATE equipment_units SET archived_at = now() WHERE archived_at IS NULL;
        UPDATE scheduled_jobs SET status = 'cancelled' WHERE status = 'pending';`);
      const c = await company(1);
      const unitId = await unit(c, 'mini_excavator', 'transported', 10);
      const { id } = await placeOrder('mini_excavator', [day(4)]);
      const offer = await pendingOffer(id);
      expect(offer?.unit_id).toBe(unitId);
      return { c, unitId, orderId: id, offerId: offer?.id as string };
    };

    it.each([
      ['снята с линии исполнителем', async (c: Company, u: string) => { await t.http().post(`/api/v1/partner/equipment/${u}/offline`).set(inOrg(c.owner, c.orgId)).expect(200); }],
      ['способ доставки изменён (повторная проверка)', async (c: Company, u: string) => { await t.http().patch(`/api/v1/partner/equipment/${u}`).set(inOrg(c.owner, c.orgId)).send({ deliveryMethod: 'self' }).expect(200); }],
      ['изменён госномер (повторная проверка)', async (c: Company, u: string) => { await t.http().patch(`/api/v1/partner/equipment/${u}`).set(inOrg(c.owner, c.orgId)).send({ regNumber: 'А123ВС77' }).expect(200); }],
    ])('открытое предложение закрывается, если техника %s; заказ возвращается в поиск', async (_name, act) => {
      const { c, unitId, orderId, offerId } = await offerFor();
      await act(c, unitId);
      expect((await pool.query('SELECT status FROM order_offers WHERE id = $1', [offerId])).rows[0].status).toBe('revoked');
      const accept = await t.http().post(`/api/v1/partner/offers/${offerId}/accept`).set(inOrg(c.owner, c.orgId));
      expect(accept.status).toBe(409);
      await jobs.runDue();
      expect((await orderRow(orderId)).status).toBe('searching');
      expect((await orderRow(orderId)).equipment_unit_id).toBeNull();
    });

    it('сервер проверяет технику при принятии, даже если предложение не закрыто (40 с ещё не истекли)', async () => {
      const { c, unitId, orderId, offerId } = await offerFor();
      // Обход штатного пути: техника снята с линии напрямую в БД, предложение осталось открытым.
      await pool.query("UPDATE equipment_units SET verification_status = 'pending', is_online = false WHERE id = $1", [unitId]);
      const res = await t.http().post(`/api/v1/partner/offers/${offerId}/accept`).set(inOrg(c.owner, c.orgId)).expect(409);
      expect(res.body).toMatchObject({ code: 'UNIT_NOT_AVAILABLE', message: 'Техника снята с линии или на повторной проверке — заказ принять нельзя' });
      expect((await pool.query('SELECT status FROM order_offers WHERE id = $1', [offerId])).rows[0].status).toBe('revoked');
      expect((await orderRow(orderId)).status).toBe('searching');
    });

    it('модератор отклонил, администратор снял с линии, компания заблокирована — принятие невозможно', async () => {
      for (const act of ['reject', 'force', 'block'] as const) {
        const { c, unitId, offerId } = await offerFor();
        if (act === 'reject') await pool.query("UPDATE equipment_units SET verification_status = 'rejected', is_online = false WHERE id = $1", [unitId]);
        if (act === 'force') await pool.query('UPDATE equipment_units SET is_online = false WHERE id = $1', [unitId]);
        if (act === 'block') await pool.query("UPDATE organizations SET status = 'blocked' WHERE id = $1", [c.orgId]);
        const res = await t.http().post(`/api/v1/partner/offers/${offerId}/accept`).set(inOrg(c.owner, c.orgId));
        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(res.status).toBeLessThan(500);
        expect((await pool.query('SELECT status FROM order_offers WHERE id = $1', [offerId])).rows[0].status).not.toBe('accepted');
      }
    });

    it('одновременно: смена способа доставки и принятие — либо принятие отклонено, либо заказ принят до ухода на проверку', async () => {
      for (let i = 0; i < 6; i++) {
        const { c, unitId, orderId, offerId } = await offerFor();
        const [patch, accept] = await Promise.all([
          t.http().patch(`/api/v1/partner/equipment/${unitId}`).set(inOrg(c.owner, c.orgId)).send({ deliveryMethod: 'self' }),
          t.http().post(`/api/v1/partner/offers/${offerId}/accept`).set(inOrg(c.owner, c.orgId)),
        ]);
        expect(patch.status).toBe(200);
        expect([204, 409]).toContain(accept.status);
        await jobs.runDue();
        const o = await orderRow(orderId);
        const offer = (await pool.query('SELECT status FROM order_offers WHERE id = $1', [offerId])).rows[0].status;
        if (accept.status === 204) {
          expect(offer).toBe('accepted');
          expect(o.status).toBe('awaiting_prepayment');
          // Условия принятого заказа не меняются (Т-12).
          expect(o.delivery_method).toBe('transported');
        } else {
          expect(offer).toBe('revoked');
          expect(o.status).toBe('searching');
          expect(o.equipment_unit_id).toBeNull();
        }
      }
    });

    it('принятый заказ сохраняет цену, способ, подачу и доставку после смены способа единицы и нового тарифа (Т-12)', async () => {
      const { c, unitId, orderId, offerId } = await offerFor();
      await t.http().post(`/api/v1/partner/offers/${offerId}/accept`).set(inOrg(c.owner, c.orgId)).expect(204);
      const before = await orderRow(orderId);
      await t.http().patch(`/api/v1/partner/equipment/${unitId}`).set(inOrg(c.owner, c.orgId)).send({ deliveryMethod: 'self' }).expect(200);
      await pool.query("INSERT INTO tariffs (category_id, region_id, kind, price_kopecks, valid_from) VALUES ($1, $2, 'rent_hour', 999900, now())", [cats['mini_excavator'], before.region_id]);
      await pool.query("UPDATE equipment_categories SET min_hours_transported = 6, delivery_hours = 2 WHERE slug = 'mini_excavator'");
      const after = await orderRow(orderId);
      for (const f of ['total_kopecks', 'rent_kopecks', 'delivery_method', 'delivery_hours', 'delivery_hour_kopecks', 'customer_delivery_kopecks', 'customer_delivery_km', 'hour_price_kopecks', 'km_price_kopecks', 'equipment_unit_id', 'status']) {
        expect(after[f]).toEqual(before[f]);
      }
      await pool.query("UPDATE equipment_categories SET min_hours_transported = 4, delivery_hours = 1 WHERE slug = 'mini_excavator'");
      // Тарифы не удаляются — возвращаем прежнюю цену новой версией.
      await pool.query("INSERT INTO tariffs (category_id, region_id, kind, price_kopecks, valid_from) VALUES ($1, $2, 'rent_hour', 250000, now())", [cats['mini_excavator'], before.region_id]);
    });
  });

  describe('сохранение условий старых и принятых заказов (Т-12)', () => {
    beforeEach(async () => {
      await pool.query('UPDATE equipment_units SET archived_at = now() WHERE archived_at IS NULL');
    });

    it('заказ до решения 10 (способ не задан): прежние строки цены и прежняя формула доставки исполнителя', async () => {
      const c = await company(1);
      await unit(c, 'mini_excavator', 'transported', 20);
      const { id } = await placeOrder('mini_excavator', [day(8)]);
      // Так выглядят заказы, созданные до миграции 0014: способ NULL, подачи нет, доставка у всей техники.
      await pool.query(`UPDATE orders SET delivery_method = NULL, delivery_hours = 0, delivery_hour_kopecks = 0, min_work_hours = NULL,
        rent_kopecks = 2000000, customer_delivery_kopecks = 400000, total_kopecks = 2400000, prepayment_kopecks = 2400000 WHERE id = $1`, [id]);
      const before = await orderRow(id);
      await t.http().post(`/api/v1/partner/offers/${(await pendingOffer(id))?.id}/accept`).set(inOrg(c.owner, c.orgId)).expect(204);
      const after = await orderRow(id);
      for (const f of ['total_kopecks', 'rent_kopecks', 'customer_delivery_kopecks', 'customer_delivery_km', 'hour_price_kopecks', 'km_price_kopecks', 'delivery_method', 'delivery_hours']) {
        expect(after[f]).toEqual(before[f]);
      }
      expect(Number(after.partner_delivery_kopecks)).toBe(Math.round(Number(after.partner_delivery_km) * 10 * 2 * 10000 / 10));
      const view = (await t.http().get(`/api/v1/client/orders/${id}`).set(bearer(client.token)).expect(200)).body;
      expect(view.price).toMatchObject({ deliveryMethod: null, deliveryHours: 0, deliveryHourKopecks: 0, rentKopecks: 2_000_000, deliveryKopecks: 400_000, totalKopecks: 2_400_000 });
    });

    it('новые настройки платформы и вида не меняют принятый заказ: смены, минимум, подача, цена', async () => {
      const c = await company(2);
      await unit(c, 'crane_upto_25', 'self', 10, {});
      const { id } = await placeOrder('crane_upto_25', [day(13, 2, '06:00')]);
      await t.http().post(`/api/v1/partner/offers/${(await pendingOffer(id))?.id}/accept`).set(inOrg(c.owner, c.orgId)).expect(204);
      const before = await orderRow(id);
      const shiftsBefore = (await pool.query('SELECT hours, starts_at, ends_at FROM order_shifts WHERE order_id = $1 ORDER BY seq', [id])).rows;
      expect(shiftsBefore.map((x) => x.hours)).toEqual([10, 3]);
      await pool.query("INSERT INTO platform_settings (key, value) VALUES ('max_shift_hours', '8'), ('min_multiday_day_hours', '10') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value");
      await pool.query("UPDATE equipment_categories SET min_hours_self = 6, delivery_hours = 2, default_delivery_method = 'transported' WHERE slug = 'crane_upto_25'");
      try {
        const after = await orderRow(id);
        for (const f of ['total_kopecks', 'rent_kopecks', 'delivery_method', 'delivery_hours', 'delivery_hour_kopecks', 'min_work_hours', 'customer_delivery_kopecks', 'partner_delivery_kopecks', 'hour_price_kopecks']) {
          expect(after[f]).toEqual(before[f]);
        }
        expect((await pool.query('SELECT hours, starts_at, ends_at FROM order_shifts WHERE order_id = $1 ORDER BY seq', [id])).rows).toEqual(shiftsBefore);
        // А новый расчёт уже идёт по новым настройкам.
        await unit(c, 'crane_upto_25', 'self', 12, {});
        const fresh = await quote('crane_upto_25', [day(13, 5, '06:00')]).expect(201);
        expect(fresh.body.shifts.map((x: { hours: number }) => x.hours)).toEqual([8, 5]);
        expect(fresh.body.deliveryHours).toBe(2);
      } finally {
        await pool.query("DELETE FROM platform_settings WHERE key IN ('max_shift_hours', 'min_multiday_day_hours')");
        await pool.query("UPDATE equipment_categories SET min_hours_self = 4, delivery_hours = 1, default_delivery_method = 'self' WHERE slug = 'crane_upto_25'");
      }
    });
  });

  describe('правила вида техники из админки (Т-8)', () => {
    it('суперадмин меняет минимум и подачу — новый расчёт по новым правилам, запись в журнале; модератор не может', async () => {
      await pool.query('UPDATE equipment_units SET archived_at = now() WHERE archived_at IS NULL');
      const sa = await t.adminLogin(`rules${seq}@kovsh.test`, 'superadmin');
      const mod = await t.adminLogin(`rulesm${seq}@kovsh.test`, 'moderator');
      const c = await company(1);
      await unit(c, 'backhoe_loader', 'self', 10);
      const id = cats['backhoe_loader'];
      await t.http().patch(`/api/v1/admin/catalog/categories/${id}`).set(bearer(mod)).send({ minHoursSelf: 6 }).expect(403);
      await t.http().patch(`/api/v1/admin/catalog/categories/${id}`).set(bearer(sa)).send({ minHoursSelf: 0 }).expect(400);
      try {
        await t.http().patch(`/api/v1/admin/catalog/categories/${id}`).set(bearer(sa)).send({ minHoursSelf: 6, deliveryHours: 2 }).expect(200);
        const rules = (await t.http().get(`/api/v1/catalog/categories/${id}/rules`).set(bearer(client.token)).expect(200)).body;
        expect(rules).toMatchObject({ minHoursSelf: 6, deliveryHours: 2, maxShiftHours: 10, minMultidayDayHours: 8 });
        const low = await quote('backhoe_loader', [day(5)]).expect(422);
        expect(low.body).toMatchObject({ code: 'BELOW_MIN_HOURS', message: 'Минимальная продолжительность аренды этой техники — 6 ч', details: { minHours: 6 } });
        const ok = await quote('backhoe_loader', [day(6)]).expect(201);
        expect(ok.body).toMatchObject({ deliveryHours: 2, deliveryHourKopecks: 600_000, minWorkHours: 6 });
        const audit = await pool.query("SELECT after FROM admin_audit_log WHERE action = 'catalog.category.update' AND entity_id = $1 ORDER BY created_at DESC LIMIT 1", [id]);
        expect(audit.rows[0].after).toMatchObject({ minHoursSelf: 6, deliveryHours: 2 });
      } finally {
        await pool.query("UPDATE equipment_categories SET min_hours_self = 4, delivery_hours = 1 WHERE id = $1", [id]);
      }
    });
  });

  describe('продление вторым машинистом (Т-6)', () => {
    beforeEach(async () => {
      await pool.query('UPDATE equipment_units SET archived_at = now() WHERE archived_at IS NULL');
    });
    const shifts = async (id: string) =>
      (await pool.query('SELECT seq, hours, operator_user_id, starts_at, ends_at, status FROM order_shifts WHERE order_id = $1 ORDER BY seq', [id])).rows;
    const request = (op: { token: string }, c: Company, id: string, hours: number) =>
      t.http().post(`/api/v1/partner/operator/orders/${id}/extensions`).set(inOrg(op.token, c.orgId)).send({ hours });
    const approve = (id: string, ext: string) => t.http().post(`/api/v1/client/orders/${id}/extensions/${ext}/approve`).set(bearer(client.token));

    it('в пределах 10 ч — тот же машинист и та же смена (8 + 2 = 10), без подачи и доставки', async () => {
      const c = await company(1);
      await unit(c, 'backhoe_loader', 'self', 10);
      const { id } = await placeOrder('backhoe_loader', [day(8)]);
      const op = await acceptPayStart(c, id);
      const ext = await request(op, c, id, 2).expect(201);
      expect(ext.body).toMatchObject({ status: 'requested', firstHours: 2, secondHours: 0, amountKopecks: 600_000 });
      await approve(id, ext.body.id).expect(204);
      const s = await shifts(id);
      expect(s.map((x) => x.hours)).toEqual([10]);
      const o = await orderRow(id);
      expect(Number(o.total_kopecks) + Number(o.extra_kopecks)).toBe(3_300_000);
    });

    it('П-15: 8 ч + 4 ч — до назначения второго машиниста подтвердить нельзя; после назначения смены 10 + 2, 39 000 ₽', async () => {
      const c = await company(2);
      await unit(c, 'backhoe_loader', 'self', 10);
      const { id } = await placeOrder('backhoe_loader', [day(8)]);
      const op = await acceptPayStart(c, id);
      const ext = await request(op, c, id, 4).expect(201);
      expect(ext.body).toMatchObject({ status: 'awaiting_operator', firstHours: 2, secondHours: 2, amountKopecks: 1_200_000 });
      // Срок — общий механизм Л-2: assignment_deadline_min (10 минут).
      const job = await pool.query("SELECT run_at FROM scheduled_jobs WHERE type = 'extension_assign_deadline' AND status = 'pending' AND payload->>'extensionId' = $1", [ext.body.id]);
      const leftMin = (new Date(job.rows[0].run_at).getTime() - Date.now()) / 60_000;
      expect(leftMin).toBeGreaterThan(9.5);
      expect(leftMin).toBeLessThanOrEqual(10);
      expect((await approve(id, ext.body.id).expect(409)).body.code).toBe('EXTENSION_UNAVAILABLE');
      // Список свободных машинистов: первый занят (у него смена в этот день), второй свободен.
      const avail = (await t.http().get(`/api/v1/partner/orders/${id}/extensions/${ext.body.id}/available-operators`).set(inOrg(c.owner, c.orgId)).expect(200)).body;
      expect(avail.operators.find((o: { memberId: string }) => o.memberId === op.memberId).busy).toBe(true);
      const same = await t.http().post(`/api/v1/partner/orders/${id}/extensions/${ext.body.id}/assign-operator`).set(inOrg(c.owner, c.orgId)).send({ memberId: op.memberId }).expect(409);
      expect(same.body.code).toBe('OPERATOR_BUSY');
      const second = c.operators[1] as Company['operators'][number];
      await t.http().post(`/api/v1/partner/orders/${id}/extensions/${ext.body.id}/assign-operator`).set(inOrg(c.owner, c.orgId)).send({ memberId: second.memberId }).expect(204);
      const list = (await t.http().get(`/api/v1/client/orders/${id}/extensions`).set(bearer(client.token)).expect(200)).body;
      expect(list[0]).toMatchObject({ status: 'requested', hours: 4, secondOperatorAssigned: true });
      await approve(id, ext.body.id).expect(204);
      const s = await shifts(id);
      expect(s.map((x) => x.hours)).toEqual([10, 2]);
      expect(s[1].operator_user_id).toBe(second.userId);
      expect(new Date(s[1].starts_at).getTime()).toBe(new Date(s[0].ends_at).getTime());
      const o = await orderRow(id);
      expect(Number(o.extra_kopecks)).toBe(1_200_000);
      expect(Number(o.total_kopecks) + Number(o.extra_kopecks)).toBe(3_900_000);
      // День второго машиниста занят этим заказом (П-4).
      const busy = await pool.query("SELECT shift_id FROM operator_day_assignments WHERE user_id = $1 AND status = 'active'", [second.userId]);
      expect(busy.rows).toHaveLength(1);
      expect(busy.rows[0].shift_id).toBeTruthy();
      // Первый машинист закончил — заказ ждёт второго; второй выполняет свою смену; комиссия — один раз от полной суммы.
      await t.http().post(`/api/v1/partner/operator/orders/${id}/status-events`).set(inOrg(op.token, c.orgId)).send({ events: [ev('finished')] }).expect(200);
      expect((await orderRow(id)).status).toBe('assigned');
      await t.http().post(`/api/v1/partner/operator/orders/${id}/status-events`).set(inOrg(second.token, c.orgId))
        .send({ events: [ev('en_route'), ev('arrived'), ev('in_progress'), ev('finished')] }).expect(200);
      expect((await orderRow(id)).status).toBe('awaiting_completion_confirmation');
    });

    it('П-16: 10 минут истекли без второго машиниста — предлагается только 2 ч из 4, само не включается; подтверждение — смена 10 ч, 33 000 ₽', async () => {
      const c = await company(1);
      await unit(c, 'backhoe_loader', 'self', 10);
      const { id } = await placeOrder('backhoe_loader', [day(8)]);
      const op = await acceptPayStart(c, id);
      const ext = await request(op, c, id, 4).expect(201);
      await pool.query("UPDATE scheduled_jobs SET run_at = now() - interval '1 second' WHERE type = 'extension_assign_deadline' AND status = 'pending'");
      await jobs.runDue();
      const list = (await t.http().get(`/api/v1/client/orders/${id}/extensions`).set(bearer(client.token)).expect(200)).body;
      expect(list[0]).toMatchObject({ status: 'requested', partial: true, hours: 2, requestedHours: 4, amountKopecks: 600_000, note: 'Доступно 2 ч из 4 ч: второго машиниста нет' });
      const offerEvent = await pool.query("SELECT payload FROM domain_events WHERE order_id = $1 AND type = 'order.extension_partial_offer'", [id]);
      expect(offerEvent.rows[0].payload).toMatchObject({ availableHours: 2, requestedHours: 4 });
      // Частичное продление не активируется само.
      expect((await shifts(id)).map((x) => x.hours)).toEqual([8]);
      expect(Number((await orderRow(id)).extra_kopecks)).toBe(0);
      // Назначить второго машиниста после срока нельзя.
      const late = await t.http().post(`/api/v1/partner/orders/${id}/extensions/${ext.body.id}/assign-operator`).set(inOrg(c.owner, c.orgId)).send({ memberId: op.memberId }).expect(409);
      expect(late.body.code).toBe('ORDER_STATUS_CONFLICT');
      await approve(id, ext.body.id).expect(204);
      expect((await shifts(id)).map((x) => x.hours)).toEqual([10]);
      const o = await orderRow(id);
      expect(Number(o.total_kopecks) + Number(o.extra_kopecks)).toBe(3_300_000);
      // Машинист отработал 10 ч: дальнейшее продление — только вторым машинистом, по тому же порядку.
      const more = await request(op, c, id, 1).expect(201);
      expect(more.body).toMatchObject({ status: 'awaiting_operator', firstHours: 0, secondHours: 1 });
      await t.http().post(`/api/v1/partner/orders/${id}/extensions/${more.body.id}/no-operator`).set(inOrg(c.owner, c.orgId)).expect(204);
      const last = (await t.http().get(`/api/v1/client/orders/${id}/extensions`).set(bearer(client.token)).expect(200)).body.pop();
      expect(last.status).toBe('cancelled');
    });

    const assignSecond = (c: Company, id: string, ext: string, memberId: string) =>
      t.http().post(`/api/v1/partner/orders/${id}/extensions/${ext}/assign-operator`).set(inOrg(c.owner, c.orgId)).send({ memberId });
    const finishAndComplete = async (c: Company, id: string, ops: Company['operators']) => {
      for (const op of ops) {
        const own = (await shifts(id)).filter((x) => x.operator_user_id === op.userId && x.status !== 'finished');
        if (!own.length) continue;
        const evs = own[0].status === 'in_progress' ? [ev('finished')] : [ev('en_route'), ev('arrived'), ev('in_progress'), ev('finished')];
        await t.http().post(`/api/v1/partner/operator/orders/${id}/status-events`).set(inOrg(op.token, c.orgId)).send({ events: evs }).expect(200);
      }
      const o = await orderRow(id);
      if (Number(o.extra_kopecks) > 0) {
        const pay = await t.http().post(`/api/v1/client/orders/${id}/payments`).set(bearer(client.token)).expect(201);
        expect(pay.body).toMatchObject({ part: 'extra', amountKopecks: Number(o.extra_kopecks) });
        await devPay(pay.body.confirmationUrl);
      }
      await t.http().post(`/api/v1/client/orders/${id}/confirm-completion`).set(bearer(client.token)).expect(204);
      return orderRow(id);
    };

    it('деньги П-15 (10 + 2, два машиниста): комиссия 12% один раз от 39 000 ₽, подача и доставка не повторяются', async () => {
      const c = await company(2);
      await unit(c, 'backhoe_loader', 'self', 10);
      const { id } = await placeOrder('backhoe_loader', [day(8)]);
      const op = await acceptPayStart(c, id);
      const ext = await request(op, c, id, 4).expect(201);
      await assignSecond(c, id, ext.body.id, (c.operators[1] as Company['operators'][number]).memberId).expect(204);
      await approve(id, ext.body.id).expect(204);
      const o = await finishAndComplete(c, id, c.operators);
      expect(o.status).toBe('completed');
      // Подача и доставка — как при расчёте; продление — только часы × тариф.
      expect(Number(o.delivery_hour_kopecks)).toBe(300_000);
      expect(Number(o.customer_delivery_kopecks)).toBe(0);
      expect(Number(o.partner_delivery_kopecks)).toBe(0);
      expect(Number(o.total_kopecks)).toBe(2_700_000);
      expect(Number(o.extra_kopecks)).toBe(1_200_000);
      expect(o.extra_hours).toBe(4);
      expect(Number(o.commission_kopecks)).toBe(468_000);
      expect(Number(o.agent_kopecks)).toBe(0);
      expect(Number(o.platform_kopecks)).toBe(468_000);
      expect(Number(o.delivery_subsidy_kopecks)).toBe(0);
      // Исполнитель — компания; распределение между машинистами платформа не ведёт.
      expect(Number(o.partner_amount_kopecks)).toBe(3_432_000);
      const settled = await pool.query("SELECT count(*)::int AS n FROM ledger_transactions WHERE order_id = $1 AND kind = 'order_settled'", [id]).catch(() => null);
      if (settled) expect(settled.rows[0].n).toBe(1);
      const s = await shifts(id);
      expect(s.map((x) => x.hours)).toEqual([10, 2]);
      expect(s.every((x) => x.status === 'finished')).toBe(true);
    });

    it('деньги П-15 с независимым диспетчером: 7% диспетчеру и 5% платформе от полной суммы с продлением', async () => {
      const c = await company(2);
      await unit(c, 'backhoe_loader', 'self', 10);
      const agentOwner = await t.login(phone());
      const agent = (await t.http().post('/api/v1/partner/organizations').set(bearer(agentOwner.token)).send({
        kind: 'agent', legalForm: 'llc', name: `ООО Диспетчер ${innSeq}`, representativeName: 'Петров П.П.', inn: innLegal(innSeq), ogrn: ogrnLegal(innSeq++),
        legalAddress: 'Москва, 2', email: 'd@b.ru', contactPhone: '+79160000098',
      }).expect(201)).body;
      const { id } = await placeOrder('backhoe_loader', [day(8)]);
      // Заказ диспетчера (Н-27): для распределения важна только привязка диспетчера к заказу.
      await pool.query('UPDATE orders SET agent_org_id = $2 WHERE id = $1', [id, agent.id]);
      const op = await acceptPayStart(c, id);
      const ext = await request(op, c, id, 4).expect(201);
      await assignSecond(c, id, ext.body.id, (c.operators[1] as Company['operators'][number]).memberId).expect(204);
      await approve(id, ext.body.id).expect(204);
      const o = await finishAndComplete(c, id, c.operators);
      expect(o.status).toBe('completed');
      expect(Number(o.commission_kopecks)).toBe(468_000);
      expect(Number(o.agent_kopecks)).toBe(273_000);
      expect(Number(o.platform_kopecks)).toBe(195_000);
      expect(Number(o.partner_amount_kopecks)).toBe(3_432_000);
    });

    it('срок назначения второго машиниста берётся из настройки assignment_deadline_min (Т-6.5)', async () => {
      await pool.query("INSERT INTO platform_settings (key, value) VALUES ('assignment_deadline_min', '15') ON CONFLICT (key) DO UPDATE SET value = '15'");
      try {
        const c = await company(2);
        await unit(c, 'backhoe_loader', 'self', 10);
        const { id } = await placeOrder('backhoe_loader', [day(8)]);
        const op = await acceptPayStart(c, id);
        const ext = await request(op, c, id, 4).expect(201);
        const row = await pool.query("SELECT assign_deadline_at FROM order_extensions WHERE id = $1", [ext.body.id]);
        const job = await pool.query("SELECT run_at FROM scheduled_jobs WHERE type = 'extension_assign_deadline' AND status = 'pending' AND payload->>'extensionId' = $1", [ext.body.id]);
        const left = (new Date(job.rows[0].run_at).getTime() - Date.now()) / 60_000;
        expect(left).toBeGreaterThan(14.5);
        expect(left).toBeLessThanOrEqual(15);
        expect(new Date(row.rows[0].assign_deadline_at).getTime()).toBe(new Date(job.rows[0].run_at).getTime());
      } finally {
        await pool.query("DELETE FROM platform_settings WHERE key = 'assignment_deadline_min'");
      }
    });

    it('назначение второго машиниста на 9-й минуте — полное продление доступно; срок затем ничего не меняет', async () => {
      const c = await company(2);
      await unit(c, 'backhoe_loader', 'self', 10);
      const { id } = await placeOrder('backhoe_loader', [day(8)]);
      const op = await acceptPayStart(c, id);
      const ext = await request(op, c, id, 4).expect(201);
      // Прошло 9 минут: до срока осталась минута.
      await pool.query("UPDATE order_extensions SET assign_deadline_at = now() + interval '1 minute' WHERE id = $1", [ext.body.id]);
      await pool.query("UPDATE scheduled_jobs SET run_at = now() + interval '1 minute' WHERE type = 'extension_assign_deadline' AND status = 'pending' AND payload->>'extensionId' = $1", [ext.body.id]);
      await assignSecond(c, id, ext.body.id, (c.operators[1] as Company['operators'][number]).memberId).expect(204);
      const job = await pool.query("SELECT status FROM scheduled_jobs WHERE type = 'extension_assign_deadline' AND payload->>'extensionId' = $1", [ext.body.id]);
      expect(job.rows.map((r) => r.status)).toEqual(['cancelled']);
      // Даже если задание срока всё же выполнится — продление уже не «ждёт машиниста», ничего не меняется.
      await app.get(JobsService).schedule('extension_assign_deadline', { orderId: id, extensionId: ext.body.id }, new Date(Date.now() - 1000));
      await jobs.runDue();
      const list = (await t.http().get(`/api/v1/client/orders/${id}/extensions`).set(bearer(client.token)).expect(200)).body;
      expect(list[0]).toMatchObject({ status: 'requested', hours: 4, partial: false, secondOperatorAssigned: true });
      await approve(id, ext.body.id).expect(204);
      expect((await shifts(id)).map((x) => x.hours)).toEqual([10, 2]);
    });

    it('после истечения 10 минут частичное продление не активируется само и не создаёт обязательств; смена закончилась — закрывается', async () => {
      const c = await company(1);
      const unitId = await unit(c, 'backhoe_loader', 'self', 10);
      const { id } = await placeOrder('backhoe_loader', [day(8)]);
      const op = await acceptPayStart(c, id);
      const booking0 = (await pool.query("SELECT upper(period) AS e FROM unit_bookings WHERE order_id = $1 AND status = 'active'", [id])).rows[0].e;
      const payments0 = (await pool.query('SELECT count(*)::int AS n FROM payments WHERE order_id = $1', [id])).rows[0].n;
      const ext = await request(op, c, id, 4).expect(201);
      await pool.query("UPDATE scheduled_jobs SET run_at = now() - interval '1 second' WHERE type = 'extension_assign_deadline' AND status = 'pending'");
      await jobs.runDue();
      await jobs.runDue();
      const o = await orderRow(id);
      expect(Number(o.extra_kopecks)).toBe(0);
      expect(o.extra_hours).toBe(0);
      expect((await shifts(id)).map((x) => x.hours)).toEqual([8]);
      expect(new Date((await pool.query("SELECT upper(period) AS e FROM unit_bookings WHERE order_id = $1 AND status = 'active'", [id])).rows[0].e).getTime()).toBe(new Date(booking0).getTime());
      expect((await pool.query('SELECT count(*)::int AS n FROM payments WHERE order_id = $1', [id])).rows[0].n).toBe(payments0);
      expect((await pool.query("SELECT count(*)::int AS n FROM domain_events WHERE order_id = $1 AND type = 'order.payment_due' AND payload->>'reason' = 'extension'", [id])).rows[0].n).toBe(0);
      expect((await pool.query("SELECT count(*)::int AS n FROM operator_day_assignments WHERE extension_id = $1", [ext.body.id])).rows[0].n).toBe(0);
      expect((await t.http().post(`/api/v1/client/orders/${id}/payments`).set(bearer(client.token))).status).toBeGreaterThanOrEqual(400);
      // Событие зафиксировано в истории заказа.
      const h = await pool.query("SELECT actor_type, reason, meta FROM order_status_history WHERE order_id = $1 AND meta->>'extensionId' = $2", [id, ext.body.id]);
      expect(h.rows[0]).toMatchObject({ actor_type: 'system', reason: 'Срок назначения второго машиниста истёк', meta: { result: 'partial_offer', availableHours: 2, requestedHours: 4 } });
      // Машинист завершил смену, заказчик так и не подтвердил: продление закрыто, подтвердить нельзя, долгов нет.
      await t.http().post(`/api/v1/partner/operator/orders/${id}/status-events`).set(inOrg(op.token, c.orgId)).send({ events: [ev('finished')] }).expect(200);
      const list = (await t.http().get(`/api/v1/client/orders/${id}/extensions`).set(bearer(client.token)).expect(200)).body;
      expect(list[0].status).toBe('cancelled');
      expect((await approve(id, ext.body.id)).status).toBe(404);
      await t.http().post(`/api/v1/client/orders/${id}/confirm-completion`).set(bearer(client.token)).expect(204);
      const done = await orderRow(id);
      expect(done.status).toBe('completed');
      expect(Number(done.commission_kopecks)).toBe(Math.round(Number(done.total_kopecks) * 0.12));
      expect((await pool.query('SELECT count(*)::int AS n FROM customer_debts WHERE order_id = $1', [id])).rows[0].n).toBe(0);
      expect(unitId).toBeTruthy();
    });

    it('«Свободного машиниста нет» фиксируется в истории; частичное продление ждёт подтверждения заказчика', async () => {
      const c = await company(1);
      await unit(c, 'backhoe_loader', 'self', 10);
      const { id } = await placeOrder('backhoe_loader', [day(8)]);
      const op = await acceptPayStart(c, id);
      const ext = await request(op, c, id, 4).expect(201);
      await t.http().post(`/api/v1/partner/orders/${id}/extensions/${ext.body.id}/no-operator`).set(inOrg(c.owner, c.orgId)).expect(204);
      const h = await pool.query("SELECT actor_type, actor_id, reason, meta FROM order_status_history WHERE order_id = $1 AND meta->>'extensionId' = $2", [id, ext.body.id]);
      expect(h.rows[0]).toMatchObject({ actor_type: 'partner', actor_id: c.ownerId, reason: 'Исполнитель: свободного второго машиниста нет', meta: { result: 'partial_offer', availableHours: 2 } });
      expect(Number((await orderRow(id)).extra_kopecks)).toBe(0);
      expect((await shifts(id)).map((x) => x.hours)).toEqual([8]);
      // Задание срока отменено — повторно ничего не произойдёт.
      expect((await pool.query("SELECT count(*)::int AS n FROM scheduled_jobs WHERE type = 'extension_assign_deadline' AND status = 'pending' AND payload->>'extensionId' = $1", [ext.body.id])).rows[0].n).toBe(0);
      await approve(id, ext.body.id).expect(204);
      expect((await shifts(id)).map((x) => x.hours)).toEqual([10]);
      expect(Number((await orderRow(id)).extra_kopecks)).toBe(600_000);
    });

    it('второй машинист занят в этот день другим заказом — назначить нельзя (П-4)', async () => {
      const c = await company(2);
      await unit(c, 'backhoe_loader', 'self', 10);
      await unit(c, 'backhoe_loader', 'self', 12);
      const first = await placeOrder('backhoe_loader', [day(8)]);
      const op = await acceptPayStart(c, first.id);
      const other = await placeOrder('backhoe_loader', [day(8)]);
      await t.http().post(`/api/v1/partner/offers/${(await pendingOffer(other.id))?.id}/accept`).set(inOrg(c.owner, c.orgId)).expect(204);
      await devPay((await t.http().post(`/api/v1/client/orders/${other.id}/payments`).set(bearer(client.token)).expect(201)).body.confirmationUrl);
      const second = c.operators[1] as Company['operators'][number];
      await t.http().post(`/api/v1/partner/orders/${other.id}/assign-operator`).set(inOrg(c.owner, c.orgId)).send({ memberId: second.memberId }).expect(204);
      const ext = await request(op, c, first.id, 4).expect(201);
      const busy = await t.http().post(`/api/v1/partner/orders/${first.id}/extensions/${ext.body.id}/assign-operator`).set(inOrg(c.owner, c.orgId)).send({ memberId: second.memberId }).expect(409);
      expect(busy.body.code).toBe('OPERATOR_BUSY');
    });

    it('заказчик отклонил продление — день второго машиниста освобождается', async () => {
      const c = await company(2);
      await unit(c, 'backhoe_loader', 'self', 10);
      const { id } = await placeOrder('backhoe_loader', [day(8)]);
      const op = await acceptPayStart(c, id);
      const ext = await request(op, c, id, 4).expect(201);
      const second = c.operators[1] as Company['operators'][number];
      await t.http().post(`/api/v1/partner/orders/${id}/extensions/${ext.body.id}/assign-operator`).set(inOrg(c.owner, c.orgId)).send({ memberId: second.memberId }).expect(204);
      await t.http().post(`/api/v1/client/orders/${id}/extensions/${ext.body.id}/reject`).set(bearer(client.token)).expect(204);
      const left = await pool.query("SELECT count(*)::int AS n FROM operator_day_assignments WHERE user_id = $1 AND status = 'active'", [second.userId]);
      expect(left.rows[0].n).toBe(0);
    });
  });
});
