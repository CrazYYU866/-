import AsyncStorage from '@react-native-async-storage/async-storage';
import { api, ApiError, post } from '@kovsh/mobile';
import * as Crypto from 'expo-crypto';

/**
 * Офлайн-очередь машиниста (Р-18, П-15): статусы и координаты сначала сохраняются на телефоне,
 * затем отправляются пачкой. Каждое событие имеет свой id — повторная отправка не создаёт дублей.
 */
export interface StatusPoint { lat: number; lng: number; accuracy?: number; recordedAt?: string }
export interface StatusEvent { clientEventId: string; orderId: string; orgId: string; status: 'en_route' | 'arrived' | 'in_progress' | 'finished'; recordedAt: string; point?: StatusPoint; locationUnavailableReason?: string }
export interface GpsPoint { lat: number; lng: number; accuracy?: number; speed?: number; heading?: number; mocked?: boolean; recordedAt: string }

const EVENTS = 'kovsh.partner.queue.events';
const POINTS = 'kovsh.partner.queue.points';

async function read<T>(key: string): Promise<T> {
  try { return JSON.parse((await AsyncStorage.getItem(key)) ?? 'null') ?? ([] as T); } catch { return [] as T; }
}
const write = (key: string, v: unknown) => AsyncStorage.setItem(key, JSON.stringify(v));

/**
 * Изменения очереди — строго по одному: фоновая задача GPS, экран смены и отправка пишут в одно хранилище,
 * и одновременные «прочитал → дописал → сохранил» иначе теряли бы точки или статусы.
 */
let chain: Promise<unknown> = Promise.resolve();
function locked<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.catch(() => undefined);
  return run;
}

/** `recordedAt` — момент нажатия кнопки (а не момент, когда удалось получить координаты). */
export function enqueueStatus(e: Omit<StatusEvent, 'clientEventId' | 'recordedAt'> & { recordedAt?: string }): Promise<StatusEvent> {
  return locked(async () => {
    const ev: StatusEvent = { ...e, clientEventId: Crypto.randomUUID(), recordedAt: e.recordedAt ?? new Date().toISOString() };
    await write(EVENTS, [...(await read<StatusEvent[]>(EVENTS)), ev]);
    return ev;
  });
}

export function enqueuePoints(orderId: string, orgId: string, points: GpsPoint[]): Promise<void> {
  if (!points.length) return Promise.resolve();
  return locked(async () => {
    const q = await readPoints();
    const entry = q[orderId] ?? { orgId, points: [] };
    // Телефон может отдать одну и ту же точку дважды (отложенная доставка в фоне) — повтор не записываем.
    const seen = new Set(entry.points.map((p) => p.recordedAt));
    const fresh = points.filter((p) => !seen.has(p.recordedAt) && (seen.add(p.recordedAt), true));
    if (!fresh.length) return;
    // На случай долгого отсутствия связи храним не больше 2000 последних точек по заказу (на объекте это ~33 часа).
    entry.points = [...entry.points, ...fresh].sort((a, b) => a.recordedAt.localeCompare(b.recordedAt)).slice(-2000);
    q[orderId] = entry;
    await write(POINTS, q);
  });
}

export const pendingStatusCount = async (orderId?: string) => (await read<StatusEvent[]>(EVENTS)).filter((e) => !orderId || e.orderId === orderId).length;

let flushing: Promise<void> | null = null;

type PointStore = Record<string, { orgId: string; points: GpsPoint[] }>;
const pointKey = (p: GpsPoint) => `${p.recordedAt}|${p.lat}|${p.lng}`;
const readPoints = async (): Promise<PointStore> => {
  const cur = await read<PointStore>(POINTS);
  return Array.isArray(cur) ? {} : cur;
};
function removePoints(orderId: string, sent: GpsPoint[]) {
  return locked(async () => {
    const keys = new Set(sent.map(pointKey));
    const cur = await readPoints();
    if (!cur[orderId]) return;
    cur[orderId].points = cur[orderId].points.filter((p) => !keys.has(pointKey(p)));
    if (!cur[orderId].points.length) delete cur[orderId];
    await write(POINTS, cur);
  });
}
function removeEvents(ids: Set<string>) {
  return locked(async () => {
    await write(EVENTS, (await read<StatusEvent[]>(EVENTS)).filter((e) => !ids.has(e.clientEventId)));
  });
}

/** Сервер ответил, что передача по заказу больше не нужна (смена завершена, заказ отменён или снят с компании). */
let onTrackingNotActive: ((orderId: string) => void) | null = null;
export function setTrackingNotActiveHandler(fn: (orderId: string) => void) { onTrackingNotActive = fn; }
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
        let pts = [...(points[orderId]?.points ?? [])].sort((x, y) => x.recordedAt.localeCompare(y.recordedAt));
        // После «Завершил работу» координаты не передаются: точки, снятые позже отметки, удаляются на телефоне.
        const finishedAt = evs.find((e) => e.status === 'finished')?.recordedAt;
        if (finishedAt) {
          const late = pts.filter((p) => p.recordedAt > finishedAt);
          if (late.length) {
            await removePoints(orderId, late);
            pts = pts.filter((p) => p.recordedAt <= finishedAt);
          }
        }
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
              if (err instanceof ApiError && err.code === 'TRACKING_NOT_ACTIVE') onTrackingNotActive?.(orderId);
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
