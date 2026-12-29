-- Решение 10: тарифная модель — работа + час подачи + доставка тралом, способ доставки единицы, смена машиниста 10 ч,
-- продление вторым машинистом. Старые тарифы, расчёты и заказы не удаляются и не пересчитываются (Т-12):
-- у заказов до решения 10 способ доставки не заполнен (NULL) — они показываются и считаются по сохранённым суммам.

-- ── Вид техники: способ доставки по умолчанию, минимумы, часы подачи (Т-2, Т-3, Т-8) ─────────────
ALTER TABLE equipment_categories
  ADD COLUMN default_delivery_method text NOT NULL DEFAULT 'self' CHECK (default_delivery_method IN ('self', 'transported')),
  ADD COLUMN min_hours_self int NOT NULL DEFAULT 4 CHECK (min_hours_self BETWEEN 1 AND 24),
  ADD COLUMN min_hours_transported int NOT NULL DEFAULT 8 CHECK (min_hours_transported BETWEEN 1 AND 24),
  ADD COLUMN delivery_hours int NOT NULL DEFAULT 1 CHECK (delivery_hours BETWEEN 0 AND 24);

-- Значения по умолчанию, согласованные 29.12.2026 (docs/TARIFFS.md): перевозятся 7 видов.
UPDATE equipment_categories SET default_delivery_method = 'transported'
  WHERE slug IN ('mini_excavator', 'crawler_excavator', 'mini_loader', 'bulldozer_upto_20', 'bulldozer_over_20', 'road_roller', 'soil_roller');
-- Исключение: мини-экскаватор — 4 + 1 при любом способе доставки (Т-3).
UPDATE equipment_categories SET min_hours_transported = 4 WHERE slug = 'mini_excavator';
-- Трал — тягач + платформа + водитель (Т-10).
UPDATE equipment_categories SET name = 'Трал (с тягачом и водителем)',
  description = COALESCE(description, 'Автопоезд: тягач, платформа и водитель. Аренда одного прицепа не предоставляется.')
  WHERE slug = 'lowbed_trailer';

-- ── Единица техники: фактический способ доставки (Т-2) ──────────────────────────────────────────
ALTER TABLE equipment_units
  ADD COLUMN delivery_method text NOT NULL DEFAULT 'self' CHECK (delivery_method IN ('self', 'transported'));
-- Уже заведённые единицы получают способ своего вида; исполнитель уточняет его, модерация проверяет (Т-2.1).
UPDATE equipment_units u SET delivery_method = c.default_delivery_method FROM equipment_categories c WHERE c.id = u.category_id;

-- ── Расчёт и заказ: фиксация способа доставки, подачи и минимума (Т-1, Т-12) ─────────────────────
-- Тариф за км нужен только перевозимой технике: у техники своим ходом его может не быть.
ALTER TABLE quotes
  ALTER COLUMN delivery_tariff_id DROP NOT NULL,
  ALTER COLUMN km_price_kopecks DROP NOT NULL,
  ADD COLUMN delivery_method text CHECK (delivery_method IN ('self', 'transported')),
  ADD COLUMN delivery_hours int NOT NULL DEFAULT 0,
  ADD COLUMN delivery_hour_kopecks bigint NOT NULL DEFAULT 0,
  ADD COLUMN min_work_hours int;

ALTER TABLE orders
  ALTER COLUMN delivery_tariff_id DROP NOT NULL,
  ALTER COLUMN km_price_kopecks DROP NOT NULL,
  ADD COLUMN delivery_method text CHECK (delivery_method IN ('self', 'transported')),
  ADD COLUMN delivery_hours int NOT NULL DEFAULT 0,
  ADD COLUMN delivery_hour_kopecks bigint NOT NULL DEFAULT 0,
  ADD COLUMN min_work_hours int;

-- ── Продление сверх 10 ч вторым машинистом (Т-6) ────────────────────────────────────────────────
-- awaiting_operator — ждём, пока исполнитель назначит второго машиниста (10 минут, общий механизм Л-2);
-- requested — заказчик решает. Частичное продление (после неудачного назначения) — тоже requested, но partial.
ALTER TABLE order_extensions DROP CONSTRAINT order_extensions_status_check;
ALTER TABLE order_extensions ADD CONSTRAINT order_extensions_status_check
  CHECK (status IN ('awaiting_operator', 'requested', 'approved', 'rejected', 'cancelled'));
DROP INDEX order_extensions_one_open_uq;
CREATE UNIQUE INDEX order_extensions_one_open_uq ON order_extensions (order_id) WHERE status IN ('awaiting_operator', 'requested');
ALTER TABLE order_extensions
  ADD COLUMN requested_hours int,                         -- сколько просили изначально
  ADD COLUMN first_hours int,                             -- сколько продлевает текущий машинист (до 10 ч в смене)
  ADD COLUMN second_hours int NOT NULL DEFAULT 0,         -- остаток — смена второго машиниста
  ADD COLUMN second_member_id uuid REFERENCES organization_members (id),
  ADD COLUMN second_user_id uuid REFERENCES users (id),
  ADD COLUMN second_shift_id uuid REFERENCES order_shifts (id),
  ADD COLUMN assign_deadline_at timestamptz,
  ADD COLUMN partial boolean NOT NULL DEFAULT false,
  ADD COLUMN note text;
UPDATE order_extensions SET requested_hours = hours, first_hours = hours;
ALTER TABLE order_extensions ALTER COLUMN requested_hours SET NOT NULL, ALTER COLUMN first_hours SET NOT NULL;
ALTER TABLE order_extensions ADD CONSTRAINT order_extensions_split_check CHECK (first_hours >= 0 AND second_hours >= 0 AND first_hours + second_hours = hours);

-- Второй машинист занимает свой день сразу при назначении (П-4: одна смена в день), ещё до появления смены.
ALTER TABLE operator_day_assignments
  ALTER COLUMN shift_id DROP NOT NULL,
  ADD COLUMN extension_id uuid REFERENCES order_extensions (id),
  ADD CONSTRAINT operator_day_assignments_target_check CHECK (shift_id IS NOT NULL OR extension_id IS NOT NULL);
