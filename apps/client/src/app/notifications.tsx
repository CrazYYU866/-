import { NotificationsScreen } from '@kovsh/mobile';
import { router } from 'expo-router';

export default function Notifications() {
  return <NotificationsScreen onOpen={(n) => { if (n.order_id) router.push({ pathname: '/order/[id]', params: { id: n.order_id } }); }} />;
}
