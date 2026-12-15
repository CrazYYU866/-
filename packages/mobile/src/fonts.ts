import { useFonts } from 'expo-font';
import { Onest_400Regular } from '@expo-google-fonts/onest/400Regular';
import { Onest_600SemiBold } from '@expo-google-fonts/onest/600SemiBold';
import { Onest_700Bold } from '@expo-google-fonts/onest/700Bold';
import { Onest_800ExtraBold } from '@expo-google-fonts/onest/800ExtraBold';
import type { TextStyle } from 'react-native';

/**
 * Шрифт Onest: 4 начертания (≈ 400 КБ). Файлы входят в сборку приложения, из сети не загружаются.
 * Android не подбирает начертание по fontWeight для подключённых шрифтов, поэтому вес переводится в имя файла.
 */
export const FONT_FAMILY = {
  regular: 'Onest_400Regular',
  semibold: 'Onest_600SemiBold',
  bold: 'Onest_700Bold',
  heavy: 'Onest_800ExtraBold',
} as const;

export function useAppFonts(): boolean {
  const [loaded, error] = useFonts({ Onest_400Regular, Onest_600SemiBold, Onest_700Bold, Onest_800ExtraBold });
  // Если шрифт не загрузился — показываем системный, а не пустой экран.
  return loaded || !!error;
}

export function familyFor(weight: TextStyle['fontWeight']): string {
  const w = weight === 'bold' ? 700 : weight === 'normal' || weight === undefined ? 400 : Number(weight);
  if (w >= 750) return FONT_FAMILY.heavy;
  if (w >= 700) return FONT_FAMILY.bold;
  if (w >= 500) return FONT_FAMILY.semibold;
  return FONT_FAMILY.regular;
}
