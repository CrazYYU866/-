import AsyncStorage from '@react-native-async-storage/async-storage';
import { auth, getOrgId } from '@kovsh/mobile';
import Constants, { ExecutionEnvironment } from 'expo-constants';
import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import { Platform } from 'react-native';
import { enqueuePoints, flushQueue, setTrackingNotActiveHandler, type GpsPoint, type StatusPoint } from './queue';

/**
 * GPS машиниста (ТЗ §9, П-1, П-2): координаты передаются с «Выехал» до «Завершил работу».
 * — В пути (до «Прибыл») заказчик видит движение.
 * — На объекте (после «Прибыл») заказчику движение не показывается; координаты фиксируются для контроля заказа
 *   и разбора спорных ситуаций, реже — чтобы беречь батарею за долгую смену.
 * — После «Завершил работу» и при отмене заказа передача прекращается. До «Выехал» местоположение не собирается.
 * На телефоне работает фоновая задача: трек идёт и при свёрнутом приложении и заблокированном экране
 * (Android — постоянное уведомление, iOS — индикатор геолокации). Без связи точки копятся и уходят пачкой.
 */
const TASK = 'kovsh-operator-gps';
/** Expo Go: фоновая геолокация и push в нём недоступны — работаем в режиме «пока приложение открыто». */
export const isExpoGo = Constants.executionEnvironment === ExecutionEnvironment.StoreClient;
const ACTIVE = 'kovsh.partner.gps.active';
export type TrackPhase = 'en_route' | 'on_site';
interface Active { orderId: string; orgId: string; phase?: TrackPhase }

/** Частота передачи: в пути — часто (живая карта у заказчика), на объекте — реже (только фиксация присутствия). */
const RATE: Record<TrackPhase, { accuracy: Location.Accuracy; timeInterval: number; distanceInterval: number; deferred: number }> = {
  en_route: { accuracy: Location.Accuracy.High, timeInterval: 15_000, distanceInterval: 30, deferred: 30_000 },
  on_site: { accuracy: Location.Accuracy.Balanced, timeInterval: 60_000, distanceInterval: 25, deferred: 120_000 },
};
const NOTIFICATION: Record<TrackPhase, { notificationTitle: string; notificationBody: string }> = {
  en_route: { notificationTitle: 'Вы в пути к объекту', notificationBody: 'Заказчик видит, где вы. Передача продолжится до завершения работы.' },
  on_site: { notificationTitle: 'Вы на объекте', notificationBody: 'Координаты фиксируются для контроля заказа до «Завершил работу». Заказчик движение не видит.' },
};

const toPoint = (l: Location.LocationObject): GpsPoint => ({
  lat: l.coords.latitude,
  lng: l.coords.longitude,
  accuracy: l.coords.accuracy ?? undefined,
  speed: l.coords.speed !== null && l.coords.speed >= 0 ? Math.min(l.coords.speed, 100) : undefined,
  heading: l.coords.heading !== null && l.coords.heading >= 0 ? l.coords.heading : undefined,
  // Android: местоположение подменено программой — сервер отметит точку как недостоверную.
  mocked: l.mocked ? true : undefined,
  recordedAt: new Date(l.timestamp).toISOString(),
});

async function active(): Promise<Active | null> {
  try { return JSON.parse((await AsyncStorage.getItem(ACTIVE)) ?? 'null'); } catch { return null; }
}

if (Platform.OS !== 'web' && !isExpoGo && !TaskManager.isTaskDefined(TASK)) {
  TaskManager.defineTask<{ locations: Location.LocationObject[] }>(TASK, async ({ data, error }) => {
    if (error || !data?.locations?.length) return;
    const a = await active();
    if (!a) return;
    // Приложение могло быть запущено системой только ради задачи — поднимаем сессию из хранилища.
    if (!auth.current) await auth.load();
    await enqueuePoints(a.orderId, a.orgId, data.locations.map(toPoint));
    await flushQueue().catch(() => undefined);
  });
}

let webWatch: Location.LocationSubscription | null = null;

export type StartResult = { ok: true; background: boolean } | { ok: false; reason: 'permission_denied' | 'gps_off' };

/** Нужно ли показать пояснение перед запросом фоновой геолокации (требование Google Play и App Store). */
export async function needsBackgroundDisclosure(): Promise<boolean> {
  if (Platform.OS === 'web' || isExpoGo) return false;
  return (await Location.getBackgroundPermissionsAsync()).status !== 'granted';
}

/** Запрос доступа к геолокации «при использовании» (перед первой отметкой «Выехал»). Отказ не мешает отметить статус. */
export async function requestLocationAccess(): Promise<boolean> {
  return (await Location.requestForegroundPermissionsAsync().catch(() => null))?.status === 'granted';
}

export async function startTracking(orderId: string, orgId = getOrgId() ?? '', askBackground = true, phase: TrackPhase = 'en_route'): Promise<StartResult> {
  const fg = await Location.requestForegroundPermissionsAsync();
  if (fg.status !== 'granted') return { ok: false, reason: 'permission_denied' };
  if (Platform.OS !== 'web' && !(await Location.hasServicesEnabledAsync())) return { ok: false, reason: 'gps_off' };
  await AsyncStorage.setItem(ACTIVE, JSON.stringify({ orderId, orgId, phase } satisfies Active));
  const rate = RATE[phase];

  const foreground = async (): Promise<StartResult> => {
    // Передача, пока приложение открыто: браузер, Expo Go (там нет фоновой геолокации) или фон запрещён/недоступен.
    webWatch?.remove();
    webWatch = await Location.watchPositionAsync({ accuracy: rate.accuracy, timeInterval: rate.timeInterval, distanceInterval: rate.distanceInterval }, (l) => {
      enqueuePoints(orderId, orgId, [toPoint(l)]).then(() => flushQueue()).catch(() => undefined);
    });
    return { ok: true, background: false };
  };
  if (Platform.OS === 'web' || isExpoGo) return foreground();

  const bg = askBackground ? await Location.requestBackgroundPermissionsAsync() : await Location.getBackgroundPermissionsAsync();
  try {
    if (await Location.hasStartedLocationUpdatesAsync(TASK)) await Location.stopLocationUpdatesAsync(TASK);
    await Location.startLocationUpdatesAsync(TASK, {
      accuracy: rate.accuracy,
      timeInterval: rate.timeInterval,
      distanceInterval: rate.distanceInterval,
      deferredUpdatesInterval: rate.deferred,
      pausesUpdatesAutomatically: false,
      activityType: phase === 'en_route' ? Location.LocationActivityType.AutomotiveNavigation : Location.LocationActivityType.Other,
      showsBackgroundLocationIndicator: true,
      foregroundService: { ...NOTIFICATION[phase], notificationColor: '#F5B000' },
    });
  } catch {
    // Фоновая задача недоступна (нет разрешения «Всегда» на iOS и т. п.) — статус всё равно отмечается, координаты — пока открыто.
    return foreground();
  }
  return { ok: true, background: bg.status === 'granted' };
}

/**
 * Передача должна идти, а не идёт (приложение перезапущено, Expo Go закрывали) — возобновить без новых запросов разрешений.
 * Если разрешения нет, ничего не делает: статус всё равно отмечается, а на экране смены показано предупреждение.
 */
export async function ensureTracking(orderId: string, orgId: string, phase: TrackPhase): Promise<void> {
  const a = await active();
  const running = Platform.OS === 'web' || isExpoGo ? webWatch !== null : await Location.hasStartedLocationUpdatesAsync(TASK).catch(() => false);
  if (running && a?.orderId === orderId && (a.phase ?? 'en_route') === phase) return;
  if ((await Location.getForegroundPermissionsAsync().catch(() => null))?.status !== 'granted') return;
  await startTracking(orderId, orgId, false, phase).catch(() => undefined);
}

export async function stopTracking(): Promise<void> {
  await AsyncStorage.removeItem(ACTIVE);
  webWatch?.remove();
  webWatch = null;
  if (Platform.OS !== 'web' && !isExpoGo && (await Location.hasStartedLocationUpdatesAsync(TASK).catch(() => false))) {
    await Location.stopLocationUpdatesAsync(TASK);
  }
  // Накопленное уйдёт в фоне; ждать сеть здесь не нужно.
  void flushQueue().catch(() => undefined);
}

export const trackingOrder = async () => (await active())?.orderId ?? null;

/**
 * Координаты для отметки статуса («Выехал», «Прибыл», «Начал работу», «Завершил работу»): место, погрешность и время,
 * когда телефон их получил. Если получить нельзя — причина (сервер принимает статус и без координат).
 * Пока идёт передача, у телефона уже есть свежая точка — берём её сразу; иначе ждём новую не дольше 5 секунд.
 */
export async function pointForStatus(): Promise<{ point?: StatusPoint; locationUnavailableReason?: 'permission_denied' | 'gps_off' | 'timeout' | 'unknown' }> {
  const asPoint = (l: Location.LocationObject): StatusPoint => ({
    lat: l.coords.latitude,
    lng: l.coords.longitude,
    accuracy: l.coords.accuracy ?? undefined,
    recordedAt: new Date(l.timestamp).toISOString(),
  });
  const wait = <T,>(ms: number, value: T) => new Promise<T>((r) => setTimeout(() => r(value), ms));
  // Отметка статуса не должна ждать GPS дольше 8 секунд: без точки сервер её всё равно примет.
  const lookup = (async () => {
    try {
      const perm = await Location.getForegroundPermissionsAsync();
      if (perm.status !== 'granted') return { locationUnavailableReason: 'permission_denied' as const };
      if (Platform.OS !== 'web' && !(await Location.hasServicesEnabledAsync())) return { locationUnavailableReason: 'gps_off' as const };
      const last = await Location.getLastKnownPositionAsync({ maxAge: 120_000 }).catch(() => null);
      if (last && Date.now() - last.timestamp <= 20_000 && (last.coords.accuracy ?? 0) <= 50) return { point: asPoint(last) };
      const fresh = await Promise.race([Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High }).catch(() => null), wait(5_000, null)]);
      const best = fresh ?? last;
      return best ? { point: asPoint(best) } : { locationUnavailableReason: 'timeout' as const };
    } catch {
      return { locationUnavailableReason: 'unknown' as const };
    }
  })();
  return Promise.race([lookup, wait(8_000, { locationUnavailableReason: 'timeout' as const })]);
}

// Сервер сообщил, что передача по заказу больше не нужна (например, заказ отменили, пока машинист был без связи), — останавливаем.
setTrackingNotActiveHandler((orderId) => {
  void trackingOrder().then((o) => (o === orderId ? stopTracking() : undefined)).catch(() => undefined);
});
