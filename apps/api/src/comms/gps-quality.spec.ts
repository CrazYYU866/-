import { classifyPoint, distanceM, plausibleMove, type QualityPoint } from './gps-quality';

const LIMITS = { maxAccuracyM: 100, maxSpeedKmh: 150, maxClockSkewSec: 300 };
const T0 = Date.UTC(2026, 11, 15, 9, 0, 0);
/** Точка в `km` к северу от базовой через `sec` секунд. */
const at = (km: number, sec: number, accuracy = 10): QualityPoint => ({ lat: 55.75 + km / 111.2, lng: 37.6, accuracy, t: T0 + sec * 1000 });

describe('достоверность GPS-точек', () => {
  it('расстояние считается верно', () => {
    expect(distanceM(at(0, 0), at(1, 0))).toBeGreaterThan(995);
    expect(distanceM(at(0, 0), at(1, 0))).toBeLessThan(1005);
  });

  it('обычная езда — достоверна; 3 км за 15 секунд (720 км/ч) — скачок', () => {
    expect(plausibleMove(at(0, 0), at(0.3, 15), 150)).toBe(true); // 72 км/ч
    expect(plausibleMove(at(0, 0), at(3, 15), 150)).toBe(false);
  });

  it('«дрожание» стоящей техники в пределах погрешности — не скачок, даже если между точками 1 секунда', () => {
    expect(plausibleMove(at(0, 0, 20), at(0.03, 1, 20), 150)).toBe(true);
  });

  it('одиночный выброс отмечается, следующая нормальная точка — достоверна', () => {
    const a = at(0, 0);
    const spike = at(5, 15);
    expect(classifyPoint(spike, { ok: a, any: { ...a, quality: 'ok' } }, LIMITS, T0 + 60_000)).toBe('jump');
    const back = at(0.2, 30);
    expect(classifyPoint(back, { ok: a, any: { ...spike, quality: 'jump' } }, LIMITS, T0 + 60_000)).toBe('ok');
  });

  it('если неверной была опорная точка, движение подтверждается двумя точками подряд', () => {
    const wrongStart = at(20, 0);
    const b = at(0, 15);
    expect(classifyPoint(b, { ok: wrongStart, any: { ...wrongStart, quality: 'ok' } }, LIMITS, T0 + 60_000)).toBe('jump');
    const c = at(0.2, 30);
    expect(classifyPoint(c, { ok: wrongStart, any: { ...b, quality: 'jump' } }, LIMITS, T0 + 60_000)).toBe('ok');
  });

  it('низкая точность, подменённое местоположение и неверные часы — недостоверны', () => {
    const none = { ok: null, any: null };
    expect(classifyPoint(at(0, 0, 250), none, LIMITS, T0)).toBe('low_accuracy');
    expect(classifyPoint({ ...at(0, 0), mocked: true }, none, LIMITS, T0)).toBe('mocked');
    expect(classifyPoint(at(0, 600), none, LIMITS, T0)).toBe('clock');
    expect(classifyPoint(at(0, 60), none, LIMITS, T0)).toBe('ok');
  });
});
