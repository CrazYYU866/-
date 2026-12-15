import { router } from 'expo-router';
import { Tabs } from 'expo-router/js-tabs';
import { Icon, NotificationsBell } from '@kovsh/mobile';
import { navTheme, useTheme } from '@kovsh/mobile';

export default function TabsLayout() {
  const t = useTheme();
  const n = navTheme(t);
  return (
    <Tabs
      screenOptions={{
        ...n, headerShadowVisible: false,
        headerRight: () => <NotificationsBell onPress={() => router.push('/notifications')} />,
      }}
    >
      <Tabs.Screen name="index" options={{ title: 'Заказать технику', tabBarLabel: 'Техника', tabBarIcon: ({ color }) => <Icon name="excavator" color={String(color)} /> }} />
      <Tabs.Screen name="orders" options={{ title: 'Мои заказы', tabBarLabel: 'Заказы', tabBarIcon: ({ color }) => <Icon name="list" color={String(color)} /> }} />
      <Tabs.Screen name="profile" options={{ title: 'Профиль', tabBarIcon: ({ color }) => <Icon name="user" color={String(color)} /> }} />
    </Tabs>
  );
}
