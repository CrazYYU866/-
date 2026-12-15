import * as Haptics from 'expo-haptics';
import { Platform } from 'react-native';

/** Вибрация-отклик. В браузере и на устройствах без вибромотора — тихо ничего не делает. */
const run = (fn: () => Promise<void>) => {
  if (Platform.OS === 'web') return;
  fn().catch(() => undefined);
};

export const haptic = {
  /** Нажатие главной кнопки, переключатель. */
  tap: () => run(() => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)),
  /** Выбор в списке, дне, варианте. */
  select: () => run(() => Haptics.selectionAsync()),
  /** Действие выполнено (заказ создан, статус отправлен). */
  success: () => run(() => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)),
  /** Ошибка (неверный код, отказ сервера). */
  error: () => run(() => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error)),
  /** Предупреждение (таймер на исходе). */
  warning: () => run(() => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning)),
};
