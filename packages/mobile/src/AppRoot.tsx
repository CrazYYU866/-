import type { ReactNode } from 'react';
import { View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { useAppFonts } from './fonts';
import { useTheme } from './theme';

/**
 * Корень приложения: жесты, безопасные зоны экрана и шрифт.
 * Пока шрифт подключается (доли секунды, файлы в самой сборке), показывается пустой фон темы — без «прыжка» шрифта.
 */
export function AppRoot({ children }: { children: ReactNode }) {
  const t = useTheme();
  const fontsReady = useAppFonts();
  return (
    <GestureHandlerRootView style={{ flex: 1, backgroundColor: t.bg }}>
      <SafeAreaProvider>{fontsReady ? children : <View style={{ flex: 1, backgroundColor: t.bg }} />}</SafeAreaProvider>
    </GestureHandlerRootView>
  );
}
