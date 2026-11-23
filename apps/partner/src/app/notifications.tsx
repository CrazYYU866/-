import { NotificationsScreen } from '@kovsh/mobile';
import { router } from 'expo-router';
import { can, useOrg } from '../lib/org';

export default function Notifications() {
  const c = can(useOrg().current);
  return (
    <NotificationsScreen onOpen={(n) => {
      if (n.type.startsWith('offer.')) return router.push('/offers');
      if (!n.order_id) return;
      if (c.operate && !c.dispatch) router.push({ pathname: '/shift/[id]', params: { id: n.order_id } });
      else router.push({ pathname: '/order/[id]', params: { id: n.order_id } });
    }} />
  );
}
