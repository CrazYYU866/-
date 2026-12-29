import { View } from 'react-native';
import { hoursWord, rub } from './format';
import { Row, T } from './ui';

/** Разбивка цены по решению 10 (Т-1, Т-11): работа, подача, доставка тралом или «своим ходом». */
export interface PriceBreakdown {
  totalHours: number;
  hourPriceKopecks: number;
  rentKopecks: number;
  /** null — заказ до решения 10: показываем прежние строки «Аренда / Доставка». */
  deliveryMethod: 'self' | 'transported' | null | undefined;
  deliveryHours?: number;
  deliveryHourKopecks?: number;
  deliveryKm: number;
  kmPriceKopecks?: number | null;
  deliveryKopecks: number;
}

export function PriceLines({ p, shifts }: { p: PriceBreakdown; shifts?: { hours: number; start?: string; end?: string }[] }) {
  if (!p.deliveryMethod) {
    return (
      <View>
        <Row label="Аренда" value={rub(p.rentKopecks)} />
        <Row label={`Доставка · ${p.deliveryKm} км`} value={rub(p.deliveryKopecks)} />
      </View>
    );
  }
  const dh = p.deliveryHours ?? 0;
  const perDay = shiftsNote(shifts, p.totalHours);
  return (
    <View>
      <Row label={`Работа · ${p.totalHours} ${hoursWord(p.totalHours)} × ${rub(p.hourPriceKopecks)}`} value={rub(p.rentKopecks)} />
      {dh > 0 ? <Row label={`Подача техники · ${dh} ${hoursWord(dh)}`} value={rub(p.deliveryHourKopecks ?? 0)} /> : null}
      {p.deliveryMethod === 'transported'
        ? <Row label={`Доставка тралом · ${p.deliveryKm} км × 2${p.kmPriceKopecks ? ` × ${rub(p.kmPriceKopecks)}` : ''}`} value={rub(p.deliveryKopecks)} />
        : <T v="small" muted>Доставка: своим ходом, отдельно не оплачивается</T>}
      {perDay ? <T v="small" muted>{perDay}</T> : null}
    </View>
  );
}

/**
 * «Работу выполнят 2 машиниста по сменам 10 ч + 2 ч, на цену не влияет» (Т-11).
 * Пояснение — только если день делится на смены разных машинистов (смены идут подряд).
 * Если смены длиннее заказанных часов (было продление, Т-6) — «на цену не влияет» не пишем: продление оплачивается отдельно.
 */
export function shiftsNote(shifts?: { hours: number; start?: string; end?: string }[], orderedHours?: number): string | null {
  if (!shifts || shifts.length < 2) return null;
  const groups: { hours: number }[][] = [];
  for (const sh of shifts) {
    const last = groups[groups.length - 1];
    const prev = last?.[last.length - 1] as { end?: string } | undefined;
    if (last && prev?.end && sh.start && new Date(prev.end).getTime() === new Date(sh.start).getTime()) last.push(sh);
    else groups.push([sh]);
  }
  const split = groups.filter((g) => g.length > 1);
  if (split.length === 0) return null;
  const n = Math.max(...split.map((g) => g.length));
  const word = n >= 5 ? 'машинистов' : 'машиниста';
  const parts = split.map((g) => g.map((x) => `${x.hours} ч`).join(' + ')).join('; ');
  const sum = shifts.reduce((a, x) => a + x.hours, 0);
  if (orderedHours !== undefined && sum !== orderedHours) return `Работу выполнят ${n} ${word} по сменам ${parts} (с учётом продления)`;
  return `Работу выполнят ${n} ${word} по сменам ${parts}, на цену не влияет`;
}
