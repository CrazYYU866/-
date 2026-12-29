/**
 * Доставка исполнителя по фактической базе (Ф-2, Р-3, П-3) с учётом способа доставки, зафиксированного в заказе (Т-7, Т-12):
 * своим ходом — 0 (у обеих сторон), перевозится — км × 2 × тариф за км заказа.
 * Заказы до решения 10 (способ не задан) считаются по прежней формуле.
 */
export function partnerDeliveryKopecks(
  order: { delivery_method?: 'self' | 'transported' | null; km_price_kopecks: string | number | null },
  kmTenths: number,
): number {
  if (order.delivery_method === 'self' || order.km_price_kopecks === null) return 0;
  return Math.round((kmTenths * 2 * Number(order.km_price_kopecks)) / 10);
}
