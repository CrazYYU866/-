import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { router, Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { ApiError, AppRoot, configureApi, Loading, navTheme, SessionProvider, usePushNavigation, usePushRegistration, useSession, useUserRealtime, useTheme } from '@kovsh/mobile';
import { useCallback, useState } from 'react';

configureApi('client');

function RootStack() {
  const { session, ready } = useSession();
  const t = useTheme();
  usePushRegistration(session?.user.id);
  useUserRealtime();
  usePushNavigation(useCallback((d: { orderId?: string }) => {
    if (d.orderId) router.push({ pathname: '/order/[id]', params: { id: d.orderId } });
  }, []));
  if (!ready) return <Loading variant="blank" />;
  return (
    <Stack screenOptions={stackOptions(t)}>
      {/* Заявка по SMS-ссылке — доступна и без входа (Н-30). */}
      <Stack.Screen name="o/[token]" options={{ title: 'Заявка' }} />
      <Stack.Protected guard={!session}>
        <Stack.Screen name="login" options={{ headerShown: false }} />
      </Stack.Protected>
      <Stack.Protected guard={!!session}>
        <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
        <Stack.Screen name="new-order/[categoryId]" options={{ title: 'Новый заказ' }} />
        <Stack.Screen name="order/[id]/index" options={{ title: 'Заказ' }} />
        <Stack.Screen name="order/[id]/chat" options={{ title: 'Переписка' }} />
        <Stack.Screen name="organizations" options={{ title: 'Организации' }} />
        <Stack.Screen name="notifications" options={{ title: 'Уведомления' }} />
      </Stack.Protected>
    </Stack>
  );
}

function stackOptions(t: ReturnType<typeof useTheme>) {
  const n = navTheme(t);
  return { headerStyle: n.headerStyle, headerShadowVisible: n.headerShadowVisible, headerTintColor: n.headerTintColor, headerTitleStyle: n.headerTitleStyle, contentStyle: n.contentStyle, headerBackButtonDisplayMode: n.headerBackButtonDisplayMode };
}

export default function RootLayout() {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: { retry: (n, e) => n < 2 && !(e instanceof ApiError && e.status >= 400 && e.status < 500), staleTime: 10_000 },
        },
      }),
  );
  return (
    <AppRoot>
      <QueryClientProvider client={client}>
        <SessionProvider>
          <StatusBar style="auto" />
          <RootStack />
        </SessionProvider>
      </QueryClientProvider>
    </AppRoot>
  );
}
