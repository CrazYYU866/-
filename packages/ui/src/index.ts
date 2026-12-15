/**
 * Дизайн-система «Ковш на Час».
 * Характер: строительная техника — тёплый «сигнальный» жёлтый на графите, крупные цели касания, спокойные нейтральные фоны.
 * Используется веб-админкой (как CSS-переменные) и мобильными приложениями (как объект темы).
 */
export const palette = {
  amber50: '#FFF8E1',
  amber100: '#FFECB3',
  amber400: '#FFC21A',
  amber500: '#F5B000', // фирменный «ковш»
  amber600: '#D99A00',
  graphite950: '#121417',
  graphite900: '#1B1E23',
  graphite800: '#262A31',
  graphite700: '#363B44',
  graphite500: '#6B7280',
  graphite300: '#C9CDD3',
  graphite200: '#E3E6EA',
  graphite100: '#F1F3F5',
  graphite50: '#F8F9FA',
  sand100: '#EDEDE8', // сгруппированные списки на белом фоне
  sand50: '#F4F4F1',
  white: '#FFFFFF',
  green600: '#1E8E4E',
  green50: '#E8F6EE',
  red600: '#D23B3B',
  red50: '#FCEBEB',
  blue600: '#2563EB',
  blue50: '#EAF1FE',
  orange600: '#D9661A',
  orange50: '#FDF0E7',
} as const;

export interface Theme {
  bg: string;
  surface: string;
  surfaceAlt: string;
  border: string;
  text: string;
  textMuted: string;
  accent: string;
  accentText: string;
  accentSoft: string;
  success: string;
  successSoft: string;
  danger: string;
  dangerSoft: string;
  info: string;
  infoSoft: string;
  warning: string;
  warningSoft: string;
  sidebar: string;
  sidebarText: string;
  /** Выбранный элемент (день, вариант, вкладка): графит, а не жёлтый — жёлтый только для главного действия. */
  selected: string;
  selectedText: string;
  /** Фон скелетона загрузки. */
  skeleton: string;
  /** Фон сгруппированного списка / карточки на фоне экрана. */
  card: string;
  /** Фон элемента управления внутри карточки (кнопки «+/−», поле). */
  control: string;
}

export const lightTheme: Theme = {
  bg: palette.white,
  surface: palette.white,
  surfaceAlt: palette.sand50,
  border: palette.sand100,
  text: palette.graphite950,
  textMuted: palette.graphite500,
  accent: palette.amber500,
  accentText: palette.graphite950,
  accentSoft: palette.amber50,
  success: palette.green600,
  successSoft: palette.green50,
  danger: palette.red600,
  dangerSoft: palette.red50,
  info: palette.blue600,
  infoSoft: palette.blue50,
  warning: palette.orange600,
  warningSoft: palette.orange50,
  sidebar: palette.graphite900,
  sidebarText: palette.graphite200,
  selected: palette.graphite950,
  selectedText: palette.white,
  skeleton: palette.sand100,
  card: palette.sand50,
  control: palette.white,
};

export const darkTheme: Theme = {
  bg: '#101214',
  surface: palette.graphite900,
  surfaceAlt: palette.graphite800,
  border: '#2C3036',
  text: palette.graphite100,
  textMuted: palette.graphite300,
  accent: palette.amber400,
  accentText: palette.graphite950,
  accentSoft: '#3A2F0B',
  success: '#3FBF73',
  successSoft: '#123222',
  danger: '#F06A6A',
  dangerSoft: '#3A1717',
  info: '#6B9BFF',
  infoSoft: '#15264A',
  warning: '#F2994A',
  warningSoft: '#3A2410',
  sidebar: '#0C0E10',
  sidebarText: palette.graphite300,
  selected: palette.graphite100,
  selectedText: palette.graphite950,
  skeleton: palette.graphite800,
  card: palette.graphite900,
  control: palette.graphite800,
};

export const space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 } as const;
/** Скругления: внутреннее = внешнее − отступ (20 → 16 → 12 → 8). */
export const radius = { sm: 8, md: 12, lg: 16, xl: 20, pill: 999 } as const;
/** Шрифт Onest (OFL-1.1). Шкала: подписи 13–14, текст 16, заголовки 18/22/28, суммы и время — 32. */
export const font = {
  family: "'Onest', system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif",
  size: { xs: 13, sm: 14, md: 16, lg: 18, xl: 22, xxl: 28, display: 32 },
  weight: { regular: 400, medium: 500, semibold: 600, bold: 700, heavy: 800 },
} as const;
/** Длительность и кривые анимаций: только отклик на действие, без фоновых эффектов. */
export const motion = { press: 120, enter: 220, exit: 160 } as const;

/** Цвет и подпись статуса заказа — одинаково в админке и приложениях. */
export const ORDER_STATUS_UI: Record<string, { label: string; tone: 'neutral' | 'info' | 'accent' | 'success' | 'danger' | 'warning' }> = {
  awaiting_customer_confirmation: { label: 'Ждёт подтверждения заказчика', tone: 'neutral' },
  searching: { label: 'Поиск исполнителя', tone: 'info' },
  offered: { label: 'Предложен исполнителю', tone: 'info' },
  search_failed: { label: 'Исполнитель не найден', tone: 'danger' },
  awaiting_prepayment: { label: 'Ждёт оплаты', tone: 'warning' },
  cancelled_unpaid: { label: 'Отменён: не оплачен', tone: 'danger' },
  awaiting_assignment: { label: 'Назначение машиниста', tone: 'accent' },
  assigned: { label: 'Машинист назначен', tone: 'accent' },
  en_route: { label: 'Едет на объект', tone: 'accent' },
  arrived: { label: 'Прибыл', tone: 'accent' },
  in_progress: { label: 'Идёт работа', tone: 'accent' },
  awaiting_completion_confirmation: { label: 'Ждёт подтверждения', tone: 'warning' },
  awaiting_final_payment: { label: 'Ждёт доплаты', tone: 'warning' },
  completed: { label: 'Завершён', tone: 'success' },
  cancelled: { label: 'Отменён', tone: 'neutral' },
  refund_pending: { label: 'Возврат', tone: 'warning' },
  disputed: { label: 'Спор', tone: 'danger' },
};

export const formatRub = (kopecks: number | null | undefined): string =>
  kopecks === null || kopecks === undefined ? '—' : `${(kopecks / 100).toLocaleString('ru-RU', { maximumFractionDigits: 2 })} ₽`;
