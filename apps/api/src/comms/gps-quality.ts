/**
 * Достоверность GPS-точек машиниста. Недостоверные точки сохраняются с отметкой (могут понадобиться при разборе спора),
 * но не показываются заказчику и не входят в расчёт пройденного расстояния.
 */
export type GpsQuality = 'ok' | 'low_accuracy' | 'jump' | 'mocked' | 'clock';

export interface QualityPoint { lat: number; lng: number; accuracy?: number | null; t: number }
export interface QualityLimits { maxAccuracyM: number; maxSpeedKmh: number; maxClockSkewSec: number }

/** Расстояние по поверхности Земли, метры. */
export function distanceM(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6_371_000;
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Могла ли техника переместиться из `from` в `to` за прошедшее время. Погрешность обеих точек вычитается из расстояния,
 * чтобы обычное «дрожание» стоящей техники не считалось скачком.
 */
export function plausibleMove(from: QualityPoint, to: QualityPoint, maxSpeedKmh: number): boolean {
  const dt = (to.t - from.t) / 1000;
  const d = Math.max(0, distanceM(from, to) - (from.accuracy ?? 0) - (to.accuracy ?? 0));
  if (d === 0) return true;
  if (dt <= 0) return false;
  return (d / dt) * 3.6 <= maxSpeedKmh;
}

/**
 * Отметка точки.
 * `prevOk` — последняя достоверная точка до этой; `prevAny` — непосредственно предыдущая (в т. ч. отмеченная как скачок).
 * Одиночный выброс: A (ok) → B (скачок от A) → C (рядом с A) — C достоверна, B — нет.
 * Неверной оказалась опорная точка (например, первая после включения GPS): A → B (скачок) → C (согласуется с B) —
 * движение подтверждено двумя точками подряд, C достоверна и становится новой опорой.
 */
export function classifyPoint(
  p: QualityPoint & { mocked?: boolean },
  prev: { ok: QualityPoint | null; any: (QualityPoint & { quality: GpsQuality }) | null },
  limits: QualityLimits,
  now = Date.now(),
): GpsQuality {
  if (p.mocked) return 'mocked';
  if (p.t > now + limits.maxClockSkewSec * 1000) return 'clock';
  if (p.accuracy != null && p.accuracy > limits.maxAccuracyM) return 'low_accuracy';
  if (!prev.ok || plausibleMove(prev.ok, p, limits.maxSpeedKmh)) return 'ok';
  if (prev.any && prev.any.quality === 'jump' && plausibleMove(prev.any, p, limits.maxSpeedKmh)) return 'ok';
  return 'jump';
}
