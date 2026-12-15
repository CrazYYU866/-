-- GPS машиниста: отметка недостоверных точек (скачки, низкая точность, подменённое местоположение, неверные часы)
-- и защита от повторной записи одной и той же точки при повторной отправке из офлайн-очереди.
-- Недостоверные точки не удаляются (могут понадобиться при разборе спора), но не показываются заказчику и не входят в расчёты.
ALTER TABLE location_pings ADD COLUMN quality text NOT NULL DEFAULT 'ok'
  CHECK (quality IN ('ok', 'low_accuracy', 'jump', 'mocked', 'clock'));

DELETE FROM location_pings a USING location_pings b
  WHERE a.id > b.id AND a.order_id = b.order_id AND a.user_id = b.user_id AND a.recorded_at = b.recorded_at;
CREATE UNIQUE INDEX location_pings_once ON location_pings (order_id, user_id, recorded_at);

-- Точка, снятая при смене статуса машинистом: точность и время получения координат на телефоне.
ALTER TABLE order_status_history ADD COLUMN point_accuracy_m real, ADD COLUMN point_recorded_at timestamptz;
