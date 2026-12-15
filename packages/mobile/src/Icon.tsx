import type { ComponentType } from 'react';
import Svg, { Path } from 'react-native-svg';
// Иконки Lucide (ISC) — по одному файлу на иконку, чтобы в сборку попадали только используемые.
import ArrowRight from 'lucide-react-native/icons/arrow-right';
import Bell from 'lucide-react-native/icons/bell';
import Building2 from 'lucide-react-native/icons/building-2';
import Calendar from 'lucide-react-native/icons/calendar';
import Camera from 'lucide-react-native/icons/camera';
import Check from 'lucide-react-native/icons/check';
import ChevronDown from 'lucide-react-native/icons/chevron-down';
import ChevronLeft from 'lucide-react-native/icons/chevron-left';
import ChevronRight from 'lucide-react-native/icons/chevron-right';
import CircleAlert from 'lucide-react-native/icons/circle-alert';
import CircleCheck from 'lucide-react-native/icons/circle-check';
import CircleX from 'lucide-react-native/icons/circle-x';
import ClipboardList from 'lucide-react-native/icons/clipboard-list';
import Clock from 'lucide-react-native/icons/clock';
import FileText from 'lucide-react-native/icons/file-text';
import HardHat from 'lucide-react-native/icons/hard-hat';
import House from 'lucide-react-native/icons/house';
import ImageIcon from 'lucide-react-native/icons/image';
import Inbox from 'lucide-react-native/icons/inbox';
import Info from 'lucide-react-native/icons/info';
import List from 'lucide-react-native/icons/list';
import Locate from 'lucide-react-native/icons/locate';
import LogOut from 'lucide-react-native/icons/log-out';
import MapPin from 'lucide-react-native/icons/map-pin';
import MessageCircle from 'lucide-react-native/icons/message-circle';
import Navigation from 'lucide-react-native/icons/navigation';
import Package from 'lucide-react-native/icons/package';
import Phone from 'lucide-react-native/icons/phone';
import Plus from 'lucide-react-native/icons/plus';
import Power from 'lucide-react-native/icons/power';
import RefreshCw from 'lucide-react-native/icons/refresh-cw';
import Search from 'lucide-react-native/icons/search';
import Send from 'lucide-react-native/icons/send';
import Settings from 'lucide-react-native/icons/settings';
import ShieldCheck from 'lucide-react-native/icons/shield-check';
import Star from 'lucide-react-native/icons/star';
import Timer from 'lucide-react-native/icons/timer';
import TriangleAlert from 'lucide-react-native/icons/triangle-alert';
import Truck from 'lucide-react-native/icons/truck';
import User from 'lucide-react-native/icons/user';
import Users from 'lucide-react-native/icons/users';
import Wallet from 'lucide-react-native/icons/wallet';
import WifiOff from 'lucide-react-native/icons/wifi-off';
import X from 'lucide-react-native/icons/x';

type LucideProps = { size?: number; color?: string; strokeWidth?: number; fill?: string };

/** Имена иконок приложения. Старые имена (chat, pin, nav, close, chevron) сохранены — экраны не меняются. */
const LUCIDE = {
  arrow: ArrowRight,
  back: ChevronLeft,
  bell: Bell,
  building: Building2,
  calendar: Calendar,
  camera: Camera,
  chat: MessageCircle,
  check: Check,
  checkCircle: CircleCheck,
  chevron: ChevronRight,
  chevronDown: ChevronDown,
  clipboard: ClipboardList,
  clock: Clock,
  close: X,
  document: FileText,
  error: CircleX,
  helmet: HardHat,
  home: House,
  image: ImageIcon,
  inbox: Inbox,
  info: Info,
  list: List,
  locate: Locate,
  logout: LogOut,
  nav: Navigation,
  offline: WifiOff,
  package: Package,
  phone: Phone,
  pin: MapPin,
  plus: Plus,
  power: Power,
  refresh: RefreshCw,
  search: Search,
  send: Send,
  settings: Settings,
  shield: ShieldCheck,
  star: Star,
  timer: Timer,
  truck: Truck,
  user: User,
  users: Users,
  wallet: Wallet,
  warning: TriangleAlert,
  alert: CircleAlert,
} satisfies Record<string, ComponentType<LucideProps>>;

/** Рисованные иконки техники (своего набора у Lucide нет; полный набор групп — отдельный этап). */
const CUSTOM: Record<string, string> = {
  excavator: 'M3 17h11M5 17a2 2 0 1 0 0 .01M12 17a2 2 0 1 0 0 .01M3 14h11v-4H8L6 14M14 12l4-7 3 3-2 4h-2',
};

export type IconName = keyof typeof LUCIDE | 'excavator';

export function Icon({ name, size = 22, color, fill, strokeWidth = 2 }: { name: IconName; size?: number; color: string; fill?: string; strokeWidth?: number }) {
  const L = (LUCIDE as Record<string, ComponentType<LucideProps>>)[name];
  if (L) return <L size={size} color={color} strokeWidth={strokeWidth} fill={fill ?? 'none'} />;
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round">
      <Path d={CUSTOM[name] ?? ''} fill={fill ?? 'none'} />
    </Svg>
  );
}
