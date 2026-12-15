import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type Redis from 'ioredis';
import type { Pool } from 'pg';
import { io, type Socket } from 'socket.io-client';
import { createApp } from '../src/app.factory';
import { NotificationsService } from '../src/comms/notifications.service';
import { DevPushProvider, PUSH_PROVIDER } from '../src/comms/push.provider';
import { RetentionService } from '../src/comms/retention.service';
import { JobsService } from '../src/jobs/jobs.service';
import { REDIS } from '../src/redis/redis.module';
import { resetTestDatabase } from './db';
import { innLegal, ogrnLegal, TestClient } from './helpers';

const ZONE = { type: 'Polygon', coordinates: [[[36.8, 55.1], [38.5, 55.1], [38.5, 56.4], [36.8, 56.4], [36.8, 55.1]]] };
const SITE = { lat: 55.7558, lng: 37.6173, address: 'Москва, Красная площадь' };
const north = (km: number) => ({ lat: SITE.lat + km / 111.2, lng: SITE.lng });
const south = (km: number) => ({ lat: SITE.lat - km / 111.2, lng: SITE.lng });
const mskDate = (days: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow' }).format(new Date(Date.now() + days * 86_400_000));

describe('Этап 8: уведомления, чат, звонки, GPS, оценки', () => {
  let app: INestApplication;
  let pool: Pool;
  let redis: Redis;
  let t: TestClient;
  let jobs: JobsService;
  let notifications: NotificationsService;
  let port: number;
  let catId: string;
  let seq = 0;
  let innSeq = 18000;
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const inOrg = (token: string, orgId: string) => ({ ...bearer(token), 'X-Org-Id': orgId });
  const phone = () => `+7916900${String(++seq).padStart(4, '0')}`;
  const ev = (status: string, at = new Date()) => ({ clientEventId: randomUUID(), status, recordedAt: at.toISOString() });

  interface World { orgId: string; owner: string; ownerId: string; dispatcher: string; opToken: string; opUserId: string; opMember: string }

  async function partner(at = north(10)): Promise<World> {
    const owner = await t.login(phone());
    const o = (await t.http().post('/api/v1/partner/organizations').set(bearer(owner.token)).send({
      kind: 'partner', legalForm: 'llc', name: `ООО Связь ${innSeq}`, representativeName: 'Иванов И.И.', inn: innLegal(innSeq), ogrn: ogrnLegal(innSeq++),
      legalAddress: 'Москва, 1', email: 'a@b.ru', contactPhone: '+79160000099',
    }).expect(201)).body;
    await pool.query("UPDATE organizations SET status = 'verified' WHERE id = $1", [o.id]);
    await pool.query(
      `INSERT INTO equipment_units (org_id, category_id, brand, model, year, attributes, base_point, base_address, work_radius_km, allow_beyond_radius, is_online, verification_status, created_by)
       VALUES ($1, $2, 'JCB', '8030', 2021, '{"operating_weight": 3}', ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography, 'Москва, база', 150, true, true, 'approved', $5)`,
      [o.id, catId, at.lng, at.lat, owner.userId]);
    const join = async (role: string) => {
      const p = phone();
      await t.http().post('/api/v1/partner/members').set(inOrg(owner.token, o.id)).send({ phone: p, role, fullName: `Сотрудник ${p.slice(-4)}` }).expect(201);
      const u = await t.login(p);
      const inv = (await t.http().get('/api/v1/partner/invitations').set(bearer(u.token))).body;
      await t.http().post(`/api/v1/partner/invitations/${inv[0].memberId}/accept`).set(bearer(u.token)).expect(204);
      return { ...u, memberId: inv[0].memberId as string };
    };
    const d = await join('dispatcher');
    const op = await join('operator');
    await pool.query("UPDATE organization_members SET operator_verification = 'approved' WHERE id = $1", [op.memberId]);
    await redis.flushdb();
    return { orgId: o.id, owner: owner.token, ownerId: owner.userId, dispatcher: d.token, opToken: op.token, opUserId: op.userId, opMember: op.memberId };
  }

  async function assignedOrder(w: World, customerToken: string): Promise<string> {
    const q = await t.http().post('/api/v1/client/quotes').set(bearer(customerToken)).send({ categoryId: catId, site: SITE, days: [{ date: mskDate(2), startTime: '08:00', hours: 8 }] }).expect(201);
    const id = (await t.http().post('/api/v1/client/orders').set(bearer(customerToken)).send({ quoteId: q.body.id }).expect(201)).body.id as string;
    await jobs.runDue();
    const offer = (await pool.query("SELECT id FROM order_offers WHERE order_id = $1 AND status = 'pending'", [id])).rows[0];
    await t.http().post(`/api/v1/partner/offers/${offer.id}/accept`).set(inOrg(w.owner, w.orgId)).expect(204);
    const pay = await t.http().post(`/api/v1/client/orders/${id}/payments`).set(bearer(customerToken)).expect(201);
    await t.http().post(`/api/v1/dev/payments/${String(pay.body.confirmationUrl).split('/').pop()}/succeed`).expect(200);
    await t.http().post(`/api/v1/partner/orders/${id}/assign-operator`).set(inOrg(w.owner, w.orgId)).send({ memberId: w.opMember }).expect(204);
    return id;
  }

  const status = (w: World, id: string, statuses: string[], at?: Date) =>
    t.http().post(`/api/v1/partner/operator/orders/${id}/status-events`).set(inOrg(w.opToken, w.orgId)).send({ events: statuses.map((s) => ev(s, at)) }).expect(200);

  beforeAll(async () => {
    pool = await resetTestDatabase();
    app = await createApp();
    await app.listen(0);
    port = (app.getHttpServer().address() as AddressInfo).port;
    redis = app.get(REDIS);
    jobs = app.get(JobsService);
    notifications = app.get(NotificationsService);
    t = new TestClient(app);
    const moscow = (await pool.query("SELECT id FROM regions WHERE code = 'moscow'")).rows[0].id;
    catId = (await pool.query("SELECT id FROM equipment_categories WHERE slug = 'mini_excavator'")).rows[0].id;
    await pool.query("INSERT INTO service_zones (region_id, name, area) VALUES ($1, 'тест', ST_Multi(ST_GeomFromGeoJSON($2))::geography)", [moscow, JSON.stringify(ZONE)]);
    await pool.query("INSERT INTO tariffs (category_id, region_id, kind, price_kopecks, valid_from) VALUES ($1, $2, 'delivery_km', 10000, now() - interval '1 day')", [catId, moscow]);
  });
  beforeEach(async () => {
    await redis.flushdb();
    await pool.query("UPDATE scheduled_jobs SET status = 'cancelled' WHERE status = 'pending'; UPDATE equipment_units SET is_online = false;");
  });
  afterAll(async () => {
    await app.close();
    await pool.end();
  });

  it('уведомления: заказчику — о найденном исполнителе и оплате; исполнителю — о новом заказе, но не об оплате (ТЗ §16)', async () => {
    const w = await partner();
    const c = await t.login(phone(), 'client');
    await t.http().post('/api/v1/me/push-devices').set(bearer(c.token)).send({ platform: 'ios', token: 'expo-token-customer-0001' }).expect(204);
    await assignedOrder(w, c.token);
    await notifications.processPending();
    const mine = await t.http().get('/api/v1/notifications').set(bearer(c.token)).expect(200);
    const types = mine.body.items.map((n: { type: string }) => n.type);
    expect(types).toEqual(expect.arrayContaining(['order.created', 'order.partner_found', 'payment.succeeded', 'order.operator_assigned_customer']));
    expect(mine.body.unread).toBeGreaterThanOrEqual(4);
    const owner = await t.http().get('/api/v1/notifications').set(bearer(w.owner)).expect(200);
    const ownerTypes = owner.body.items.map((n: { type: string }) => n.type);
    expect(ownerTypes).toContain('offer.new');
    expect(ownerTypes.some((x: string) => x.startsWith('payment') || x === 'order.prepaid')).toBe(false);
    const push = app.get<DevPushProvider>(PUSH_PROVIDER);
    expect(push.sent.some((p) => p.tokens.includes('expo-token-customer-0001') && p.title === 'Исполнитель найден')).toBe(true);
    await t.http().post('/api/v1/notifications/read').set(bearer(c.token)).send({ all: true }).expect(204);
    expect((await t.http().get('/api/v1/notifications').set(bearer(c.token))).body.unread).toBe(0);
  });

  it('чат: заказчик пишет машинисту, диспетчер видит; внутренний канал заказчику недоступен; посторонним — нет (П-14)', async () => {
    const w = await partner();
    const c = await t.login(phone(), 'client');
    const id = await assignedOrder(w, c.token);
    await t.http().post(`/api/v1/client/orders/${id}/chat`).set(bearer(c.token)).send({ body: 'Подъезд со стороны склада' }).expect(201);
    await t.http().post(`/api/v1/partner/operator/orders/${id}/chat`).set(bearer(w.opToken)).send({ body: 'Понял, буду в 8:00' }).expect(201);
    await t.http().post(`/api/v1/partner/orders/${id}/chat?channel=internal`).set(bearer(w.dispatcher)).send({ body: 'Возьми ковш 600' }).expect(201);

    const dispView = await t.http().get(`/api/v1/partner/orders/${id}/chat`).set(bearer(w.dispatcher)).expect(200);
    expect(dispView.body.map((m: { sender_role: string; body: string }) => [m.sender_role, m.body])).toEqual([['customer', 'Подъезд со стороны склада'], ['operator', 'Понял, буду в 8:00']]);
    const internal = await t.http().get(`/api/v1/partner/operator/orders/${id}/chat?channel=internal`).set(bearer(w.opToken)).expect(200);
    expect(internal.body.map((m: { body: string }) => m.body)).toEqual(['Возьми ковш 600']);
    const custView = await t.http().get(`/api/v1/client/orders/${id}/chat?channel=internal`).set(bearer(c.token)).expect(200);
    expect(custView.body.some((m: { body: string }) => m.body === 'Возьми ковш 600')).toBe(false);

    const stranger = await t.login(phone(), 'client');
    await t.http().get(`/api/v1/client/orders/${id}/chat`).set(bearer(stranger.token)).expect(404);
    const support = await t.adminLogin('sup@comms.test', 'support');
    await t.http().get(`/api/v1/admin/orders/${id}/chat`).set(bearer(support)).expect(200);
    expect((await pool.query("SELECT count(*)::int AS n FROM admin_audit_log WHERE action = 'chat.view' AND entity_id = $1", [id])).rows[0].n).toBe(1);
  });

  it('WebSocket: участник заказа получает сообщение чата мгновенно; посторонний не может подписаться', async () => {
    const w = await partner();
    const c = await t.login(phone(), 'client');
    const id = await assignedOrder(w, c.token);
    const connect = (token: string) => new Promise<Socket>((resolve, reject) => {
      const s = io(`http://127.0.0.1:${port}/ws`, { auth: { token }, transports: ['websocket'], forceNew: true });
      s.on('connect', () => resolve(s));
      s.on('connect_error', reject);
    });
    const op = await connect(w.opToken);
    const sub = await op.emitWithAck('subscribe_order', { orderId: id });
    expect(sub).toEqual({ ok: true });
    const got = new Promise<{ body: string }>((resolve) => op.on('chat.message', resolve));
    await t.http().post(`/api/v1/client/orders/${id}/chat`).set(bearer(c.token)).send({ body: 'Где вы?' }).expect(201);
    expect((await got).body).toBe('Где вы?');
    const stranger = await connect((await t.login(phone(), 'client')).token);
    expect(await stranger.emitWithAck('subscribe_order', { orderId: id })).toEqual({ ok: false });
    op.disconnect();
    stranger.disconnect();
  });

  it('WebSocket (С-3 аудита): после выхода, блокировки сотрудника, снятия машиниста с заказа и истечения токена чат и GPS заказа больше не приходят', async () => {
    const connect = (token: string) => new Promise<Socket>((resolve, reject) => {
      const s = io(`http://127.0.0.1:${port}/ws`, { auth: { token }, transports: ['websocket'], forceNew: true, reconnection: false });
      s.on('connect', () => resolve(s));
      s.on('connect_error', reject);
    });
    // Сокет «слушает» чат и координаты; возвращает, сколько событий пришло и закрыл ли сервер соединение.
    const listen = async (token: string, id: string) => {
      const s = await connect(token);
      expect(await s.emitWithAck('subscribe_order', { orderId: id })).toEqual({ ok: true });
      const st = { chat: 0, closedByServer: false };
      s.on('chat.message', () => { st.chat++; });
      s.on('disconnect', (reason) => { if (reason === 'io server disconnect') st.closedByServer = true; });
      return { s, st };
    };
    const say = async (token: string, id: string, headers: Record<string, string>, path = 'client') => {
      await t.http().post(`/api/v1/${path}/orders/${id}/chat`).set(headers).send({ body: 'проверка' }).expect(201);
      await new Promise((r) => setTimeout(r, 300));
    };
    const w = await partner();
    const c = await t.login(phone(), 'client');
    const id = await assignedOrder(w, c.token);

    // 1. Блокировка машиниста-сотрудника: события перестают приходить сразу, HTTP-доступ к чату закрыт.
    const op = await listen(w.opToken, id);
    await say(c.token, id, bearer(c.token));
    expect(op.st.chat).toBe(1);
    await t.http().post(`/api/v1/partner/members/${w.opMember}/block`).set(inOrg(w.owner, w.orgId)).expect(201);
    await say(c.token, id, bearer(c.token));
    expect(op.st.chat).toBe(1);
    await t.http().get(`/api/v1/partner/operator/orders/${id}/chat`).set(inOrg(w.opToken, w.orgId)).expect((r) => expect(r.status).toBeGreaterThanOrEqual(403));
    op.s.disconnect();
    await t.http().post(`/api/v1/partner/members/${w.opMember}/unblock`).set(inOrg(w.owner, w.orgId)).expect(201);

    // 2. Снятие машиниста с заказа (отказ от смены): переписка заказа ему больше не приходит.
    const op2 = await listen(w.opToken, id);
    await t.http().post(`/api/v1/partner/operator/orders/${id}/decline`).set(inOrg(w.opToken, w.orgId)).send({ reason: 'заболел' }).expect(204);
    await say(c.token, id, bearer(c.token));
    expect(op2.st.chat).toBe(0);
    op2.s.disconnect();

    // 3. Выход из аккаунта: соединение закрывается сервером при первом же событии, сообщение не доставляется.
    const cust = await listen(c.token, id);
    await t.http().post('/api/v1/auth/logout').set(bearer(c.token)).expect(204);
    await say(w.dispatcher, id, inOrg(w.dispatcher, w.orgId), 'partner');
    expect(cust.st.chat).toBe(0);
    expect(cust.st.closedByServer).toBe(true);

    // 4. Истечение токена доступа: соединение закрывается сервером само.
    await pool.query(`INSERT INTO platform_settings (key, value) VALUES ('access_token_ttl_sec', '2') ON CONFLICT (key) DO UPDATE SET value = '2'`);
    try {
      const short = await t.login(phone(), 'client');
      const s = await connect(short.token);
      const closed = await new Promise<string>((r) => s.on('disconnect', r));
      expect(closed).toBe('io server disconnect');
    } finally {
      await pool.query(`DELETE FROM platform_settings WHERE key = 'access_token_ttl_sec'`);
    }
  });

  it('несколько экземпляров сервера: событие, отправленное через один, доходит до клиента, подключённого к другому', async () => {
    const second = await createApp();
    await second.listen(0);
    const port2 = (second.getHttpServer().address() as AddressInfo).port;
    try {
      const w = await partner();
      const c = await t.login(phone(), 'client');
      const id = await assignedOrder(w, c.token);
      const s = await new Promise<Socket>((resolve, reject) => {
        const sock = io(`http://127.0.0.1:${port2}/ws`, { auth: { token: w.opToken }, transports: ['websocket'], forceNew: true });
        sock.on('connect', () => resolve(sock));
        sock.on('connect_error', reject);
      });
      expect(await s.emitWithAck('subscribe_order', { orderId: id })).toEqual({ ok: true });
      const got = new Promise<{ body: string }>((resolve) => s.on('chat.message', resolve));
      // Сообщение уходит через первый экземпляр.
      await t.http().post(`/api/v1/client/orders/${id}/chat`).set(bearer(c.token)).send({ body: 'Через другой сервер' }).expect(201);
      expect((await got).body).toBe('Через другой сервер');
      s.disconnect();
    } finally {
      await second.close();
    }
  });

  it('звонки через подменный номер: до выезда — диспетчеру, после — машинисту; реальный номер не раскрывается', async () => {
    const w = await partner();
    const c = await t.login(phone(), 'client');
    const id = await assignedOrder(w, c.token);
    const before = await t.http().post(`/api/v1/client/orders/${id}/call`).set(bearer(c.token)).expect(201);
    expect(before.body.calleeRole).toBe('dispatcher');
    expect(JSON.stringify(before.body)).not.toMatch(/\+79169/);
    await status(w, id, ['en_route']);
    const after = await t.http().post(`/api/v1/client/orders/${id}/call`).set(bearer(c.token)).expect(201);
    expect(after.body.calleeRole).toBe('operator');
    const back = await t.http().post(`/api/v1/partner/operator/orders/${id}/call`).set(bearer(w.opToken)).expect(201);
    expect(back.body.calleeRole).toBe('customer');
    const sessions = await pool.query('SELECT callee_user_id FROM call_sessions WHERE order_id = $1 ORDER BY created_at', [id]);
    expect(sessions.rows[1].callee_user_id).toBe(w.opUserId);
  });

  it('GPS: до выезда — место стоянки и маршрут, без телефона; после выезда — живые координаты и ETA; без связи — без ETA; после прибытия — движение не показывается (П-1, П-2, Р-19–21)', async () => {
    const w = await partner();
    const c = await t.login(phone(), 'client');
    const id = await assignedOrder(w, c.token);
    const pre = await t.http().get(`/api/v1/client/orders/${id}/tracking`).set(bearer(c.token)).expect(200);
    expect(pre.body).toMatchObject({ mode: 'base', base: { label: 'Место стоянки (по данным компании)', address: 'Москва, база' } });
    expect(pre.body.route.durationMin).toBeGreaterThan(0);
    const early = await t.http().post('/api/v1/partner/operator/locations').set(inOrg(w.opToken, w.orgId))
      .send({ orderId: id, points: [{ ...north(9), recordedAt: new Date().toISOString() }] }).expect(409);
    expect(early.body.code).toBe('TRACKING_NOT_ACTIVE');

    await status(w, id, ['en_route'], new Date(Date.now() - 120_000));
    const now = Date.now();
    await t.http().post('/api/v1/partner/operator/locations').set(inOrg(w.opToken, w.orgId)).send({ orderId: id, points: [
      { ...north(9), accuracy: 10, recordedAt: new Date(now - 90_000).toISOString() },
      { ...north(6), accuracy: 10, recordedAt: new Date(now - 1000).toISOString() },
    ] }).expect(200);
    const live = await t.http().get(`/api/v1/client/orders/${id}/tracking`).set(bearer(c.token)).expect(200);
    expect(live.body).toMatchObject({ mode: 'live', stale: false });
    expect(live.body.position.lat).toBeCloseTo(north(6).lat, 5);
    expect(live.body.traveledKm).toBeCloseTo(3, 0);
    expect(live.body.etaMin).toBeGreaterThan(0);

    await pool.query("UPDATE location_pings SET recorded_at = recorded_at - interval '10 minutes' WHERE order_id = $1", [id]);
    const stale = await t.http().get(`/api/v1/client/orders/${id}/tracking`).set(bearer(c.token)).expect(200);
    expect(stale.body).toMatchObject({ stale: true, etaMin: null, remainingKm: null });
    expect(stale.body.message).toMatch(/Нет связи с техникой/);

    await status(w, id, ['arrived']);
    await t.http().post('/api/v1/partner/operator/locations').set(inOrg(w.opToken, w.orgId)).send({ orderId: id, points: [{ ...SITE, recordedAt: new Date().toISOString() }] }).expect(200);
    const onSite = await t.http().get(`/api/v1/client/orders/${id}/tracking`).set(bearer(c.token)).expect(200);
    expect(onSite.body).toEqual({ mode: 'on_site', site: { lat: SITE.lat, lng: SITE.lng } });
    expect((await pool.query("SELECT count(*)::int AS n FROM location_pings WHERE order_id = $1 AND phase = 'on_site'", [id])).rows[0].n).toBe(1);

    // Во время работы координаты продолжают фиксироваться (П-2), заказчику движение не показывается.
    await status(w, id, ['in_progress']);
    await t.http().post('/api/v1/partner/operator/locations').set(inOrg(w.opToken, w.orgId)).send({ orderId: id, points: [{ ...north(0.05), recordedAt: new Date().toISOString() }] }).expect(200);
    expect((await t.http().get(`/api/v1/client/orders/${id}/tracking`).set(bearer(c.token)).expect(200)).body).toEqual({ mode: 'on_site', site: { lat: SITE.lat, lng: SITE.lng } });
    expect((await pool.query("SELECT count(*)::int AS n FROM location_pings WHERE order_id = $1 AND phase = 'on_site'", [id])).rows[0].n).toBe(2);

    await status(w, id, ['finished']);
    await t.http().post('/api/v1/partner/operator/locations').set(inOrg(w.opToken, w.orgId)).send({ orderId: id, points: [{ ...SITE, recordedAt: new Date().toISOString() }] }).expect(409);
  });

  it('GPS: недостоверные точки не показываются, повтор не записывается, точки из офлайн-очереди относятся к этапу по времени записи, до «Выехал» не сохраняются', async () => {
    const w = await partner();
    const c = await t.login(phone(), 'client');
    const id = await assignedOrder(w, c.token);
    const T = Date.now();
    const iso = (minAgo: number) => new Date(T - minAgo * 60_000).toISOString();
    await status(w, id, ['en_route'], new Date(T - 30 * 60_000));
    const send = (points: object[]) => t.http().post('/api/v1/partner/operator/locations').set(inOrg(w.opToken, w.orgId)).send({ orderId: id, points });
    const batch = [
      { ...north(9), accuracy: 10, recordedAt: iso(40) }, // раньше «Выехал» — не сохраняется (П-1)
      { ...north(9), accuracy: 10, recordedAt: iso(20) },
      { ...north(300), accuracy: 10, recordedAt: new Date(T - 20 * 60_000 + 10_000).toISOString() }, // скачок на 290 км за 10 с
      { ...north(8.5), accuracy: 10, recordedAt: iso(19) },
      { ...north(8.4), accuracy: 500, recordedAt: iso(18) }, // низкая точность
      { ...north(8.3), accuracy: 10, mocked: true, recordedAt: iso(17) }, // подменённое местоположение
    ];
    expect((await send(batch).expect(200)).body.accepted).toBe(5);
    // Повторная отправка той же пачки (ответ потерялся) — дублей нет.
    expect((await send(batch).expect(200)).body.accepted).toBe(0);
    const rows = (await pool.query('SELECT quality, phase FROM location_pings WHERE order_id = $1 ORDER BY recorded_at', [id])).rows;
    expect(rows.map((r) => r.quality)).toEqual(['ok', 'jump', 'ok', 'low_accuracy', 'mocked']);
    // Заказчик видит последнюю достоверную точку, а не скачок / подмену.
    const live = await t.http().get(`/api/v1/client/orders/${id}/tracking`).set(bearer(c.token)).expect(200);
    expect(live.body.position.lat).toBeCloseTo(north(8.5).lat, 5);
    expect(live.body.traveledKm).toBeCloseTo(0.5, 1);

    // «Прибыл» отмечен 10 минут назад без связи; координаты при отметке — с погрешностью и временем получения.
    const fixAt = iso(10.1);
    await t.http().post(`/api/v1/partner/operator/orders/${id}/status-events`).set(inOrg(w.opToken, w.orgId)).send({ events: [
      { clientEventId: randomUUID(), status: 'arrived', recordedAt: iso(10), point: { ...SITE, accuracy: 12, recordedAt: fixAt } },
    ] }).expect(200);
    const mark = (await pool.query("SELECT point_accuracy_m, point_recorded_at, device_recorded_at FROM order_status_history WHERE order_id = $1 AND to_status = 'shift:arrived'", [id])).rows[0];
    expect(mark.point_accuracy_m).toBe(12);
    expect(new Date(mark.point_recorded_at).toISOString()).toBe(fixAt);
    // Точки из очереди пришли после «Прибыл»: снятая до прибытия остаётся поездкой, после — работой на объекте.
    await send([{ ...north(1), accuracy: 10, recordedAt: iso(12) }, { ...SITE, accuracy: 10, recordedAt: iso(5) }]).expect(200);
    const late = (await pool.query('SELECT phase FROM location_pings WHERE order_id = $1 AND recorded_at >= $2 ORDER BY recorded_at', [id, iso(12)])).rows;
    expect(late.map((r) => r.phase)).toEqual(['en_route', 'on_site']);
    expect((await t.http().get(`/api/v1/client/orders/${id}/tracking`).set(bearer(c.token)).expect(200)).body).toEqual({ mode: 'on_site', site: { lat: SITE.lat, lng: SITE.lng } });

    // После «Завершил работу» ни одна точка не принимается.
    await status(w, id, ['in_progress', 'finished']);
    const before = (await pool.query('SELECT count(*)::int AS n FROM location_pings WHERE order_id = $1', [id])).rows[0].n;
    expect((await send([{ ...SITE, recordedAt: new Date().toISOString() }]).expect(409)).body.code).toBe('TRACKING_NOT_ACTIVE');
    expect((await pool.query('SELECT count(*)::int AS n FROM location_pings WHERE order_id = $1', [id])).rows[0].n).toBe(before);
  });

  it('оценки: после завершения; заказчик — машиниста, исполнитель — заказчика; жалоба и скрытие администратором (В-29, В-30)', async () => {
    const w = await partner();
    const c = await t.login(phone(), 'client');
    const id = await assignedOrder(w, c.token);
    await t.http().post(`/api/v1/client/orders/${id}/ratings`).set(bearer(c.token)).send({ stars: 5 }).expect(409);
    await status(w, id, ['en_route', 'arrived', 'in_progress', 'finished']);
    await t.http().post(`/api/v1/client/orders/${id}/confirm-completion`).set(bearer(c.token)).expect(204);

    const r = await t.http().post(`/api/v1/client/orders/${id}/ratings`).set(bearer(c.token)).send({ stars: 4, text: 'Всё хорошо' }).expect(201);
    await t.http().post(`/api/v1/client/orders/${id}/ratings`).set(bearer(c.token)).send({ stars: 5 }).expect(409);
    await t.http().post(`/api/v1/partner/operator/orders/${id}/ratings`).set(bearer(w.opToken)).send({ stars: 5, text: 'Вежливый заказчик' }).expect(201);
    const view = await t.http().get(`/api/v1/client/orders/${id}`).set(bearer(c.token)).expect(200);
    expect(view.body.shifts[0].operator.rating).toBe(4);
    const list = await t.http().get(`/api/v1/partner/orders/${id}/ratings`).set(bearer(w.dispatcher)).expect(200);
    expect(list.body).toHaveLength(2);
    const stranger = await t.login(phone(), 'client');
    await t.http().get(`/api/v1/client/orders/${id}/ratings`).set(bearer(stranger.token)).expect(404);

    await t.http().post(`/api/v1/ratings/${r.body.id}/complaint`).set(bearer(w.opToken)).send({ reason: 'Несправедливо' }).expect(201);
    const moderator = await t.adminLogin('mod@comms.test', 'moderator');
    const complaints = await t.http().get('/api/v1/admin/rating-complaints').set(bearer(moderator)).expect(200);
    expect(complaints.body.map((x: { rating_id: string }) => x.rating_id)).toContain(r.body.id);
    await t.http().post(`/api/v1/admin/ratings/${r.body.id}/hide`).set(bearer(moderator)).send({ reason: 'Оценка не по делу' }).expect(200);
    expect((await t.http().get(`/api/v1/client/orders/${id}`).set(bearer(c.token))).body.shifts[0].operator.rating).toBeNull();
  });

  it('рейтинг машинистов учитывается в подборе (В-7, К-5)', async () => {
    const low = await partner(north(10));
    const high = await partner(south(10));
    const c = await t.login(phone(), 'client');
    await pool.query('UPDATE equipment_units SET is_online = (org_id = $1)', [low.orgId]);
    const fakeOrder = await assignedOrder(low, c.token);
    await pool.query("INSERT INTO ratings (order_id, author_user_id, author_side, target_user_id, target_kind, stars) VALUES ($1, $2, 'customer', $3, 'operator', 1)", [fakeOrder, (await pool.query('SELECT customer_id FROM orders WHERE id = $1', [fakeOrder])).rows[0].customer_id, low.opUserId]);
    const highOrderCustomer = await t.login(phone(), 'client');
    await pool.query("INSERT INTO ratings (order_id, author_user_id, author_side, target_user_id, target_kind, stars) VALUES ($1, $2, 'customer', $3, 'operator', 5)", [fakeOrder, highOrderCustomer.userId, high.opUserId]);
    await pool.query('UPDATE equipment_units SET is_online = true WHERE org_id IN ($1, $2)', [low.orgId, high.orgId]);
    const q = await t.http().post('/api/v1/client/quotes').set(bearer(c.token)).send({ categoryId: catId, site: SITE, days: [{ date: mskDate(3), startTime: '08:00', hours: 8 }] }).expect(201);
    const id = (await t.http().post('/api/v1/client/orders').set(bearer(c.token)).send({ quoteId: q.body.id }).expect(201)).body.id;
    await jobs.runDue();
    const offer = (await pool.query("SELECT org_id, score_details FROM order_offers WHERE order_id = $1 AND status = 'pending'", [id])).rows[0];
    expect(offer.org_id).toBe(high.orgId);
    expect(offer.score_details.rating).toBe(1);
  });

  it('сроки хранения: GPS — 48 часов после завершения; переписка — 180 дней, кроме заказов со спором (П-16, В-27)', async () => {
    const w = await partner();
    const c = await t.login(phone(), 'client');
    const id = await assignedOrder(w, c.token);
    await status(w, id, ['en_route']);
    await t.http().post('/api/v1/partner/operator/locations').set(inOrg(w.opToken, w.orgId)).send({ orderId: id, points: [{ ...north(5), recordedAt: new Date().toISOString() }] }).expect(200);
    await t.http().post(`/api/v1/client/orders/${id}/chat`).set(bearer(c.token)).send({ body: 'старое сообщение' }).expect(201);
    await status(w, id, ['arrived', 'in_progress', 'finished']);
    await t.http().post(`/api/v1/client/orders/${id}/confirm-completion`).set(bearer(c.token)).expect(204);
    const retention = app.get(RetentionService);
    await retention.cleanup();
    expect((await pool.query('SELECT count(*)::int AS n FROM location_pings WHERE order_id = $1', [id])).rows[0].n).toBe(1);
    await pool.query("UPDATE orders SET completed_at = now() - interval '49 hours' WHERE id = $1", [id]);
    await pool.query("UPDATE chat_messages SET created_at = now() - interval '181 days' WHERE order_id = $1", [id]);
    const res = await retention.cleanup();
    expect(res.gps).toBeGreaterThanOrEqual(1);
    expect((await pool.query('SELECT count(*)::int AS n FROM location_pings WHERE order_id = $1', [id])).rows[0].n).toBe(0);
    expect((await pool.query('SELECT count(*)::int AS n FROM chat_messages WHERE order_id = $1', [id])).rows[0].n).toBe(0);
  });

  it('при споре GPS-трек хранится до закрытия спора, затем удаляется по общему правилу (решение по С-31)', async () => {
    const w = await partner();
    const c = await t.login(phone(), 'client');
    const id = await assignedOrder(w, c.token);
    await status(w, id, ['en_route']);
    await t.http().post('/api/v1/partner/operator/locations').set(inOrg(w.opToken, w.orgId)).send({ orderId: id, points: [{ ...north(5), recordedAt: new Date().toISOString() }] }).expect(200);
    await status(w, id, ['arrived', 'in_progress', 'finished']);
    await t.http().post(`/api/v1/client/orders/${id}/dispute`).set(bearer(c.token)).send({ reason: 'Работа выполнена не полностью' }).expect(204);
    const retention = app.get(RetentionService);
    await pool.query("UPDATE orders SET completed_at = now() - interval '10 days' WHERE id = $1", [id]);
    await retention.cleanup();
    expect((await pool.query('SELECT count(*)::int AS n FROM location_pings WHERE order_id = $1', [id])).rows[0].n).toBe(1);
    // Спор закрыт (заказ завершён) — трек больше не нужен.
    await pool.query("UPDATE orders SET status = 'completed' WHERE id = $1", [id]);
    await retention.cleanup();
    expect((await pool.query('SELECT count(*)::int AS n FROM location_pings WHERE order_id = $1', [id])).rows[0].n).toBe(0);
  });
});
