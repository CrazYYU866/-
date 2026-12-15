import AsyncStorage from '@react-native-async-storage/async-storage';
import { api, ApiError, post } from '@kovsh/mobile';
import * as Crypto from 'expo-crypto';

/**
 * Офлайн-очередь машиниста (Р-18, П-15): статусы и координаты сначала сохраняются на телефоне,
 * затем отправляются пачкой. Каждое событие имеет свой id — повторная отправка не создаёт дублей.
 */
export interface StatusEvent { clientEventId: string; orderId: string; orgId: string; status: 'en_route' | 'arrived' | 'in_progress' | 'finished'; recordedAt: string; point?: { lat: number; lng: number }; locationUnavailableReason?: string }
export interface GpsPoint { lat: number; lng: number; accuracy?: number; speed?: number; heading?: number; recordedAt: string }

const EVENTS = 'kovsh.partner.queue.events';
const POINTS = 'kovsh.partner.queue.points';

async function read<T>(key: string): Promise<T> {
  try { return JSON.parse((await AsyncStorage.getItem(key)) ?? 'null') ?? ([] as T); } catch { return [] as T; }
}
const write = (key: string, v: unknown) => AsyncStorage.setItem(key, JSON.stringify(v));

export async function enqueueStatus(e: Omit<StatusEvent, 'clientEventId' | 'recordedAt'>): Promise<StatusEvent> {
  const ev: StatusEvent = { ...e, clientEventId: Crypto.randomUUID(), recordedAt: new Date().toISOString() };
  await write(EVENTS, [...(await read<StatusEvent[]>(EVENTS)), ev]);
  return ev;
}

export async function enqueuePoints(orderId: string, orgId: string, points: GpsPoint[]) {
  if (!points.length) return;
  const cur = await read<Record<string, { orgId: string; points: GpsPoint[] }>>(POINTS);
  const q = Array.isArray(cur) ? {} : cur;
  const entry = q[orderId] ?? { orgId, points: [] };
  // На случай долгого отсутствия связи храним не больше 2000 последних точек по заказу.
  entry.points = [...entry.points, ...points].slice(-2000);
  q[orderId] = entry;
  await write(POINTS, q);
}

export const pendingStatusCount = async (orderId?: string) => (await read<StatusEvent[]>(EVENTS)).filter((e) => !orderId || e.orderId === orderId).length;

let flushing: Promise<void> | null = null;

type PointStore = Record<string, { orgId: string; points: GpsPoint[] }>;
const pointKey = (p: GpsPoint) => `${p.recordedAt}|${p.lat}|${p.lng}`;
const readPoints = async (): Promise<PointStore> => {
  const cur = await read<PointStore>(POINTS);
  return Array.isArray(cur) ? {} : cur;
};
async function removePoints(orderId: string, sent: GpsPoint[]) {
  const keys = new Set(sent.map(pointKey));
  const cur = await readPoints();
  if (!cur[orderId]) return;
  cur[orderId].points = cur[orderId].points.filter((p) => !keys.has(pointKey(p)));
  if (!cur[orderId].points.length) delete cur[orderId];
  await write(POINTS, cur);
}
async function removeEvents(ids: Set<string>) {
  await write(EVENTS, (await read<StatusEvent[]>(EVENTS)).filter((e) => !ids.has(e.clientEventId)));
}
/** Ошибка, после которой отправку по заказу нужно прервать и повторить позже (нет сети, сбой сервера, истёк вход). */
const retryLater = (err: unknown) => !(err instanceof ApiError) || err.status === 0 || err.status >= 500 || err.status === 401;

/**
 * Отправить накопленное. Статусы и координаты по заказу уходят строго в порядке времени записи:
 * сервер относит точку к поездке или к работе на объекте по текущему статусу смены (П-2),
 * поэтому точки, снятые до «Завершил работу», должны дойти раньше этого статуса.
 * Ошибка сети — всё остаётся в очереди; отказ сервера (4xx) — повтор не поможет, отклонённое убирается (С-29).
 */
export function flushQueue(): Promise<void> {
  flushing ??= (async () => {
    try {
      const events = await read<StatusEvent[]>(EVENTS);
      const points = await readPoints();
      const orders = new Set([...events.map((e) => e.orderId), ...Object.keys(points)]);
      for (const orderId of orders) {
        const evs = events.filter((e) => e.orderId === orderId).sort((x, y) => x.recordedAt.localeCompare(y.recordedAt));
        const pts = [...(points[orderId]?.points ?? [])].sort((x, y) => x.recordedAt.localeCompare(y.recordedAt));
        const orgId = evs[0]?.orgId ?? points[orderId]?.orgId ?? '';
        while (evs.length || pts.length) {
          const nextEvent = evs[0];
          // 1) точки, снятые раньше ближайшего статуса
          const until = nextEvent ? pts.findIndex((p) => p.recordedAt >= nextEvent.recordedAt) : -1;
          const before = pts.splice(0, Math.min(until === -1 ? pts.length : until, 500));
          if (before.length) {
            try {
              await post('/partner/operator/locations', { orderId, points: before }, points[orderId]?.orgId ?? orgId);
            } catch (err) {
              if (retryLater(err)) break;
            }
            await removePoints(orderId, before);
            continue;
          }
          if (!nextEvent) break;
          // 2) статусы до следующей точки
          const nextPoint = pts[0];
          const group = evs.filter((e) => !nextPoint || e.recordedAt <= nextPoint.recordedAt).slice(0, 50);
          try {
            await api(`/partner/operator/orders/${orderId}/status-events`, {
              method: 'POST',
              body: { events: group.map(({ orderId: _o, orgId: _g, ...rest }) => rest) },
              orgOverride: group[0]!.orgId,
            });
          } catch (err) {
            if (retryLater(err)) break;
          }
          await removeEvents(new Set(group.map((e) => e.clientEventId)));
          evs.splice(0, group.length);
        }
      }
    } finally {
      flushing = null;
    }
  })();
  return flushing;
}
