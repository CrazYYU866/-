import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { api, post } from './api';
import { dateTime } from './format';
import { Icon } from './Icon';
import { radius, space, useTheme } from './theme';
import { Button, Card, ErrorView, Loading, T } from './ui';

export interface NotificationItem { id: number; type: string; title: string; body: string; order_id: string | null; read_at: string | null; created_at: string }
interface NotificationList { items: NotificationItem[]; unread: number }

const fetchList = () => api<NotificationList>('/notifications');

/** Число непрочитанных — для колокольчика в шапке. */
export function useUnreadNotifications() {
  const q = useQuery({ queryKey: ['notifications'], queryFn: fetchList, refetchInterval: 30_000 });
  return q.data?.unread ?? 0;
}

/** Колокольчик со счётчиком. */
export function NotificationsBell({ onPress }: { onPress: () => void }) {
  const t = useTheme();
  const unread = useUnreadNotifications();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`Уведомления${unread ? `, непрочитанных ${unread}` : ''}`} onPress={onPress} hitSlop={10} style={{ paddingHorizontal: space.md }}>
      <Icon name="bell" color={t.text} />
      {unread ? (
        <View style={[s.badge, { backgroundColor: t.danger }]}><Text style={s.badgeText}>{unread > 99 ? '99+' : unread}</Text></View>
      ) : null}
    </Pressable>
  );
}

/**
 * Лента уведомлений (ТЗ §16). Те же тексты, что уходят push-уведомлениями: на тестовом доступе без push
 * (Expo Go на iPhone) уведомления проверяются здесь.
 */
export function NotificationsScreen({ onOpen }: { onOpen: (n: NotificationItem) => void }) {
  const t = useTheme();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['notifications'], queryFn: fetchList, refetchInterval: 15_000 });
  const read = useMutation({
    mutationFn: (body: { ids?: number[]; all?: boolean }) => post('/notifications/read', body),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['notifications'] }),
  });
  return (
    <ScrollView style={{ backgroundColor: t.bg }} contentContainerStyle={s.body} refreshControl={<RefreshControl refreshing={q.isRefetching} onRefresh={() => { void q.refetch(); }} />}>
      {q.isLoading ? <Loading variant="inline" /> : null}
      {q.error ? <ErrorView error={q.error} onRetry={() => q.refetch()} /> : null}
      {q.data?.unread ? <Button kind="ghost" small title="Отметить все прочитанными" loading={read.isPending} onPress={() => read.mutate({ all: true })} /> : null}
      {q.data && !q.data.items.length ? <T muted center>Уведомлений пока нет. Здесь появятся новости по заказам.</T> : null}
      {q.data?.items.map((n) => (
        <Card key={n.id} accent={!n.read_at} onPress={() => { if (!n.read_at) read.mutate({ ids: [Number(n.id)] }); onOpen(n); }}>
          <View style={s.row}>
            <T style={{ fontWeight: n.read_at ? '500' : '700', flex: 1 }}>{n.title}</T>
            {!n.read_at ? <View style={[s.dot, { backgroundColor: t.accent }]} /> : null}
          </View>
          <T muted>{n.body}</T>
          <T v="small" muted>{dateTime(new Date(n.created_at).toISOString())}</T>
        </Card>
      ))}
    </ScrollView>
  );
}

const s = StyleSheet.create({
  body: { padding: space.lg, gap: space.md, width: '100%', maxWidth: 640, alignSelf: 'center' },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  dot: { width: 10, height: 10, borderRadius: 5 },
  badge: { position: 'absolute', top: -4, right: 4, minWidth: 18, height: 18, borderRadius: radius.pill, paddingHorizontal: 4, alignItems: 'center', justifyContent: 'center' },
  badgeText: { color: '#fff', fontSize: 11, fontFamily: 'Onest_700Bold' },
});
