import { Children, isValidElement, useEffect, useState, type ReactNode } from 'react';
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View, type PressableProps, type StyleProp, type TextInputProps, type TextStyle, type ViewStyle } from 'react-native';
import Animated, { Easing, useAnimatedStyle, useReducedMotion, useSharedValue, withRepeat, withSequence, withTiming } from 'react-native-reanimated';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ApiError } from './api';
import { haptic } from './feedback';
import { familyFor } from './fonts';
import { Icon, type IconName } from './Icon';
import { font, radius, space, toneColors, useTheme, type Tone } from './theme';

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);
const PRESS_EASE = Easing.bezier(0.23, 1, 0.32, 1);

export function Screen({ children, scroll = true, footer, edges, onRefresh, refreshing }: { children: ReactNode; scroll?: boolean; footer?: ReactNode; edges?: ('top' | 'bottom')[]; onRefresh?: () => void; refreshing?: boolean }) {
  const t = useTheme();
  const body = scroll ? (
    <ScrollView
      contentContainerStyle={s.screenBody}
      keyboardShouldPersistTaps="handled"
      refreshControl={onRefresh ? <RefreshControl refreshing={!!refreshing} onRefresh={onRefresh} tintColor={t.textMuted} /> : undefined}
    >
      {children}
    </ScrollView>
  ) : (
    <View style={[s.screenBody, { flex: 1 }]}>{children}</View>
  );
  return (
    <SafeAreaView edges={edges ?? []} style={{ flex: 1, backgroundColor: t.bg }}>
      <View style={s.column}>
        {body}
        {footer ? <View style={[s.footer, { borderTopColor: t.border, backgroundColor: t.surface }]}>{footer}</View> : null}
      </View>
    </SafeAreaView>
  );
}

type TextVariant = 'display' | 'title' | 'h2' | 'h3' | 'body' | 'small' | 'label';

/** Вес из стиля → файл начертания Onest (Android не подбирает начертание сам). */
function withFamily(style: StyleProp<TextStyle>): TextStyle {
  const flat = StyleSheet.flatten(style) ?? {};
  const { fontWeight, ...rest } = flat;
  return { ...rest, fontFamily: rest.fontFamily ?? familyFor(fontWeight) };
}

export function T({ children, v = 'body', muted, style, center, numberOfLines }: { children: ReactNode; v?: TextVariant; muted?: boolean; style?: StyleProp<TextStyle>; center?: boolean; numberOfLines?: number }) {
  const t = useTheme();
  return (
    <Text numberOfLines={numberOfLines} style={withFamily([s[v], { color: muted ? t.textMuted : t.text }, center && { textAlign: 'center' }, style])}>
      {children}
    </Text>
  );
}

/**
 * Нажимаемая область с откликом: лёгкое уменьшение (0,97) за 120 мс.
 * Если в системе включено «Уменьшение движения» — только прозрачность.
 */
export function PressableScale({ children, style, onPress, disabled, scaleTo = 0.97, ...rest }: Omit<PressableProps, 'style' | 'children'> & { children: ReactNode; style?: StyleProp<ViewStyle>; scaleTo?: number }) {
  const reduce = useReducedMotion();
  const p = useSharedValue(0);
  const a = useAnimatedStyle(() => (reduce ? { opacity: 1 - p.value * 0.2 } : { transform: [{ scale: 1 - p.value * (1 - scaleTo) }] }));
  return (
    <AnimatedPressable
      {...rest}
      disabled={disabled}
      onPress={onPress}
      onPressIn={(e) => { p.value = withTiming(1, { duration: 120, easing: PRESS_EASE }); rest.onPressIn?.(e); }}
      onPressOut={(e) => { p.value = withTiming(0, { duration: 160, easing: PRESS_EASE }); rest.onPressOut?.(e); }}
      style={[style, a]}
    >
      {children}
    </AnimatedPressable>
  );
}

export function Card({ children, style, onPress, accent }: { children: ReactNode; style?: StyleProp<ViewStyle>; onPress?: () => void; accent?: boolean }) {
  const t = useTheme();
  const base = [s.card, { backgroundColor: accent ? t.accentSoft : t.card }, style];
  if (!onPress) return <View style={base}>{children}</View>;
  return (
    <PressableScale accessibilityRole="button" onPress={onPress} scaleTo={0.985} style={base}>
      {children}
    </PressableScale>
  );
}

export type ButtonKind = 'primary' | 'secondary' | 'danger' | 'ghost' | 'dark';

export function Button({ title, onPress, kind = 'primary', loading, disabled, small, icon, iconName }: { title: string; onPress?: () => void; kind?: ButtonKind; loading?: boolean; disabled?: boolean; small?: boolean; icon?: ReactNode; iconName?: IconName }) {
  const t = useTheme();
  const bg = { primary: t.accent, dark: t.selected, danger: t.dangerSoft, secondary: t.surfaceAlt, ghost: 'transparent' }[kind];
  const fg = { primary: t.accentText, dark: t.selectedText, danger: t.danger, secondary: t.text, ghost: t.text }[kind];
  const off = disabled || loading;
  return (
    <PressableScale
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityState={{ disabled: off, busy: loading }}
      disabled={off}
      onPress={() => {
        if (kind === 'primary' || kind === 'dark') haptic.tap();
        onPress?.();
      }}
      style={[s.btn, small && s.btnSmall, { backgroundColor: bg, opacity: off ? 0.45 : 1 }]}
    >
      {loading ? <ActivityIndicator color={fg} /> : (
        <View style={s.rowCenter}>
          {iconName ? <Icon name={iconName} size={small ? 16 : 18} color={fg} /> : icon}
          <Text numberOfLines={1} style={withFamily([s.btnText, small && { fontSize: font.size.sm }, { color: fg }])}>{title}</Text>
        </View>
      )}
    </PressableScale>
  );
}

export function Field({ label, hint, error, ...props }: TextInputProps & { label?: string; hint?: string; error?: string | null }) {
  const t = useTheme();
  const [focused, setFocused] = useState(false);
  const borderColor = error ? t.danger : focused ? t.text : t.border;
  return (
    <View style={{ gap: 6 }}>
      {label ? <T v="label" muted>{label}</T> : null}
      <TextInput
        placeholderTextColor={t.textMuted}
        {...props}
        onFocus={(e) => { setFocused(true); props.onFocus?.(e); }}
        onBlur={(e) => { setFocused(false); props.onBlur?.(e); }}
        style={withFamily([s.input, { backgroundColor: t.surface, color: t.text, borderColor }, props.multiline && { minHeight: 88, textAlignVertical: 'top', paddingTop: space.md }, props.style as StyleProp<TextStyle>])}
      />
      {error ? (
        <View style={s.rowCenterTight}><Icon name="alert" size={14} color={t.danger} /><T v="small" style={{ color: t.danger, flexShrink: 1 }}>{error}</T></View>
      ) : hint ? <T v="small" muted>{hint}</T> : null}
    </View>
  );
}

export function Pill({ label, tone = 'neutral', dot }: { label: string; tone?: Tone; dot?: boolean }) {
  const t = useTheme();
  const c = tone === 'accent' ? { bg: t.accent, fg: t.accentText } : toneColors(t, tone);
  return (
    <View style={[s.pill, { backgroundColor: c.bg }]}>
      {dot ? <View style={[s.pillDot, { backgroundColor: c.fg }]} /> : null}
      <Text style={withFamily([s.pillText, { color: c.fg }])}>{label}</Text>
    </View>
  );
}

export function Row({ label, value, strong }: { label: string; value: ReactNode; strong?: boolean }) {
  return (
    <View style={s.row}>
      <T muted style={{ flexShrink: 1 }}>{label}</T>
      {typeof value === 'string' || typeof value === 'number' ? <T style={[{ textAlign: 'right', flexShrink: 1, fontVariant: ['tabular-nums'] }, strong && { fontWeight: '700' }]}>{value}</T> : value}
    </View>
  );
}

export function Divider() {
  const t = useTheme();
  return <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: t.border, marginVertical: space.sm }} />;
}

const NOTICE_ICON: Record<Tone, IconName> = { info: 'info', accent: 'info', neutral: 'info', success: 'checkCircle', danger: 'alert', warning: 'warning' };

export function Notice({ children, tone = 'info' }: { children: ReactNode; tone?: Tone }) {
  const t = useTheme();
  const c = toneColors(t, tone);
  const fg = tone === 'accent' || tone === 'neutral' ? t.text : c.fg;
  return (
    <View style={[s.notice, { backgroundColor: c.bg }]}>
      <View style={{ paddingTop: 1 }}><Icon name={NOTICE_ICON[tone]} size={18} color={fg} /></View>
      <View style={{ flex: 1 }}>
        {typeof children === 'string' ? <Text style={withFamily([s.small, { color: fg }])}>{children}</Text> : children}
      </View>
    </View>
  );
}

/**
 * Состояние загрузки. По умолчанию — заглушки в форме списка (экран не «прыгает», когда данные приходят);
 * 'spinner' — для мелких мест, 'blank' — при запуске приложения (пустой фон темы).
 */
export function Loading({ variant = 'list' }: { variant?: 'list' | 'inline' | 'spinner' | 'blank' }) {
  const t = useTheme();
  if (variant === 'blank') return <View style={{ flex: 1, backgroundColor: t.bg }} />;
  if (variant === 'spinner') return <View style={{ padding: space.xxl, alignItems: 'center' }}><ActivityIndicator color={t.textMuted} size="large" /></View>;
  if (variant === 'inline') return <SkeletonList rows={3} />;
  return <View style={{ padding: space.lg }}><SkeletonList rows={3} /></View>;
}

/** Заглушка загрузки в форме будущего содержимого. Мягко «дышит»; при «Уменьшении движения» — статична. */
export function Skeleton({ width = '100%', height = 16, r = radius.sm, style }: { width?: ViewStyle['width']; height?: number; r?: number; style?: StyleProp<ViewStyle> }) {
  const t = useTheme();
  const reduce = useReducedMotion();
  const o = useSharedValue(1);
  useEffect(() => {
    if (reduce) return;
    o.value = withRepeat(withSequence(withTiming(0.55, { duration: 700 }), withTiming(1, { duration: 700 })), -1);
  }, [o, reduce]);
  const a = useAnimatedStyle(() => ({ opacity: o.value }));
  return <Animated.View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={[{ width, height, borderRadius: r, backgroundColor: t.skeleton }, style, a]} />;
}

/** Список-заглушка: несколько карточек-строк, пока данные загружаются. */
export function SkeletonList({ rows = 4 }: { rows?: number }) {
  const t = useTheme();
  return (
    <View accessibilityLabel="Загрузка" accessibilityRole="progressbar" style={{ gap: space.md }}>
      {Array.from({ length: rows }, (_, i) => (
        <View key={i} style={[s.card, { backgroundColor: t.card }]}>
          <Skeleton width="55%" height={18} />
          <Skeleton width="85%" height={14} />
          <Skeleton width="35%" height={14} />
        </View>
      ))}
    </View>
  );
}

/** Пустой раздел: что здесь появится и что сделать дальше. */
export function EmptyState({ icon = 'inbox', title, text, action }: { icon?: IconName; title: string; text?: string; action?: { title: string; onPress: () => void } }) {
  const t = useTheme();
  return (
    <View style={s.empty}>
      <View style={[s.emptyIcon, { backgroundColor: t.surfaceAlt }]}><Icon name={icon} size={26} color={t.textMuted} /></View>
      <T v="h3" center>{title}</T>
      {text ? <T muted center style={{ maxWidth: 320 }}>{text}</T> : null}
      {action ? <View style={{ alignSelf: 'stretch', marginTop: space.sm }}><Button kind="secondary" title={action.title} onPress={action.onPress} /></View> : null}
    </View>
  );
}

/** Ошибка загрузки: понятная причина и «Повторить». Нет сети — отдельный текст и значок. */
export function ErrorView({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const t = useTheme();
  const offline = error instanceof ApiError && error.status === 0;
  const message = error instanceof Error ? error.message : 'Не удалось загрузить данные';
  return (
    <View style={s.empty} accessibilityRole="alert">
      <View style={[s.emptyIcon, { backgroundColor: t.dangerSoft }]}><Icon name={offline ? 'offline' : 'alert'} size={26} color={t.danger} /></View>
      <T v="h3" center>{offline ? 'Нет связи' : 'Не получилось загрузить'}</T>
      <T muted center style={{ maxWidth: 320 }}>{message}</T>
      {onRetry ? <View style={{ alignSelf: 'stretch', marginTop: space.sm }}><Button kind="secondary" iconName="refresh" title="Повторить" onPress={onRetry} /></View> : null}
    </View>
  );
}

export function Choice<V extends string>({ options, value, onChange }: { options: { value: V; label: string; hint?: string }[]; value: V; onChange: (v: V) => void }) {
  const t = useTheme();
  return (
    <View style={{ gap: space.sm }}>
      {options.map((o) => {
        const on = o.value === value;
        return (
          <PressableScale key={o.value} accessibilityRole="radio" accessibilityState={{ checked: on }} scaleTo={0.985}
            onPress={() => { if (!on) haptic.select(); onChange(o.value); }}
            style={[s.choice, { borderColor: on ? t.text : t.border, backgroundColor: t.surface }]}>
            <View style={[s.radio, { borderColor: on ? t.text : t.border }]}>{on ? <View style={[s.radioDot, { backgroundColor: t.text }]} /> : null}</View>
            <View style={{ flex: 1 }}>
              <T style={{ fontWeight: '600' }}>{o.label}</T>
              {o.hint ? <T v="small" muted>{o.hint}</T> : null}
            </View>
          </PressableScale>
        );
      })}
    </View>
  );
}

export function Section({ title, children, right }: { title: string; children: ReactNode; right?: ReactNode }) {
  return (
    <View style={{ gap: space.sm }}>
      <View style={s.rowBetween}><T v="h3">{title}</T>{right}</View>
      {children}
    </View>
  );
}

/** Сгруппированный список: строки на одном фоне, разделённые тонкой линией, без рамок вокруг каждой. */
export function ListGroup({ children, title }: { children: ReactNode; title?: string }) {
  const t = useTheme();
  const items = Children.toArray(children).filter(isValidElement);
  return (
    <View style={{ gap: space.sm }}>
      {title ? <T v="label" muted style={{ paddingHorizontal: space.xs }}>{title}</T> : null}
      <View style={[s.group, { backgroundColor: t.card }]}>
        {items.map((c, i) => (
          <View key={c.key ?? i}>
            {i > 0 ? <View style={[s.groupLine, { backgroundColor: t.border }]} /> : null}
            {c}
          </View>
        ))}
      </View>
    </View>
  );
}

export function ListItem({ title, subtitle, value, icon, onPress, danger, right }: { title: string; subtitle?: string; value?: string; icon?: IconName; onPress?: () => void; danger?: boolean; right?: ReactNode }) {
  const t = useTheme();
  const color = danger ? t.danger : t.text;
  const body = (
    <View style={s.item}>
      {icon ? <Icon name={icon} size={20} color={danger ? t.danger : t.textMuted} /> : null}
      <View style={{ flex: 1, gap: 2 }}>
        <T style={{ color, fontWeight: '600' }} numberOfLines={2}>{title}</T>
        {subtitle ? <T v="small" muted numberOfLines={2}>{subtitle}</T> : null}
      </View>
      {value ? <T muted style={{ fontVariant: ['tabular-nums'] }}>{value}</T> : null}
      {right}
      {onPress && !right ? <Icon name="chevron" size={18} color={t.textMuted} /> : null}
    </View>
  );
  if (!onPress) return body;
  return <PressableScale accessibilityRole="button" accessibilityLabel={title} onPress={onPress} scaleTo={0.985}>{body}</PressableScale>;
}

const s = StyleSheet.create({
  column: { flex: 1, width: '100%', maxWidth: 640, alignSelf: 'center' },
  screenBody: { padding: space.lg, gap: space.lg, paddingBottom: space.xxl },
  footer: { padding: space.lg, gap: space.sm, borderTopWidth: StyleSheet.hairlineWidth },
  display: { fontSize: font.size.display, lineHeight: 38, fontWeight: '800', letterSpacing: -0.6, fontVariant: ['tabular-nums'] },
  title: { fontSize: font.size.xxl, lineHeight: 33, fontWeight: '700', letterSpacing: -0.5 },
  h2: { fontSize: font.size.xl, lineHeight: 27, fontWeight: '700', letterSpacing: -0.3 },
  h3: { fontSize: font.size.lg, lineHeight: 23, fontWeight: '600', letterSpacing: -0.1 },
  body: { fontSize: font.size.md, lineHeight: 22 },
  small: { fontSize: font.size.sm, lineHeight: 19 },
  label: { fontSize: font.size.xs, lineHeight: 17, fontWeight: '600' },
  card: { borderRadius: radius.lg, padding: space.lg, gap: space.sm },
  btn: { minHeight: 52, borderRadius: radius.md, alignItems: 'center', justifyContent: 'center', paddingHorizontal: space.lg },
  btnSmall: { minHeight: 40, paddingHorizontal: space.md, borderRadius: radius.sm + 2 },
  btnText: { fontSize: font.size.md, fontWeight: '700' },
  input: { minHeight: 52, borderRadius: radius.md, borderWidth: 1.5, paddingHorizontal: space.md, fontSize: font.size.md },
  pill: { alignSelf: 'flex-start', flexDirection: 'row', alignItems: 'center', gap: 5, borderRadius: radius.pill, paddingHorizontal: 10, paddingVertical: 4 },
  pillDot: { width: 6, height: 6, borderRadius: 3 },
  pillText: { fontSize: 12, fontWeight: '600' },
  row: { flexDirection: 'row', justifyContent: 'space-between', gap: space.md, paddingVertical: 2 },
  rowCenter: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  rowCenterTight: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: space.md },
  notice: { flexDirection: 'row', gap: space.sm, borderRadius: radius.md, padding: space.md },
  choice: { flexDirection: 'row', alignItems: 'center', gap: space.md, borderWidth: 1.5, borderRadius: radius.md, padding: space.md },
  radio: { width: 22, height: 22, borderRadius: 11, borderWidth: 2, alignItems: 'center', justifyContent: 'center' },
  radioDot: { width: 10, height: 10, borderRadius: 5 },
  empty: { alignItems: 'center', gap: space.sm, paddingVertical: space.xxl, paddingHorizontal: space.lg },
  emptyIcon: { width: 56, height: 56, borderRadius: 28, alignItems: 'center', justifyContent: 'center', marginBottom: space.xs },
  group: { borderRadius: radius.lg, overflow: 'hidden' },
  groupLine: { height: StyleSheet.hairlineWidth, marginLeft: space.lg },
  item: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: space.lg, paddingVertical: 14, minHeight: 52 },
});
