import { Image } from 'expo-image';
import { useEffect, useState } from 'react';
import { Platform, View, type ImageStyle, type StyleProp } from 'react-native';
import { API_URL, auth } from './api';
import { useTheme } from './theme';

/**
 * Изображение из защищённого хранилища: файл отдаётся только с токеном.
 * Фото и документы могут содержать личные данные, поэтому хранятся только в памяти (cachePolicy 'memory'):
 * на диск телефона не записываются и пропадают при закрытии приложения; при выходе из аккаунта память очищается.
 */
export function AuthImage({ fileId, style, contentFit = 'cover' }: { fileId: string; style?: StyleProp<ImageStyle>; contentFit?: 'cover' | 'contain' }) {
  const t = useTheme();
  const url = `${API_URL}/api/v1/files/${fileId}/content`;
  const token = auth.current?.accessToken;
  const [webUrl, setWebUrl] = useState<string | null>(null);
  useEffect(() => {
    if (Platform.OS !== 'web' || !token) return;
    let revoked: string | null = null;
    fetch(url, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' })
      .then((r) => (r.ok ? r.blob() : null))
      .then((b) => { if (b) { revoked = URL.createObjectURL(b); setWebUrl(revoked); } })
      .catch(() => undefined);
    return () => { if (revoked) URL.revokeObjectURL(revoked); };
  }, [url, token]);
  const placeholder = <View style={[style as object, { backgroundColor: t.skeleton }]} />;
  if (Platform.OS === 'web') return webUrl ? <Image source={{ uri: webUrl }} style={style} contentFit={contentFit} cachePolicy="none" /> : placeholder;
  return (
    <Image
      source={{ uri: url, headers: token ? { Authorization: `Bearer ${token}` } : undefined, cacheKey: `file:${fileId}` }}
      cachePolicy="memory"
      contentFit={contentFit}
      transition={150}
      style={[style, { backgroundColor: t.skeleton }]}
      accessibilityIgnoresInvertColors
    />
  );
}

/** Очистка кеша изображений при выходе из аккаунта: в памяти не остаётся фото и документов прошлого пользователя. */
export async function clearImageCaches(): Promise<void> {
  if (Platform.OS === 'web') return;
  await Promise.all([Image.clearMemoryCache(), Image.clearDiskCache()]).catch(() => undefined);
}
