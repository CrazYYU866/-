import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { io, type Socket } from 'socket.io-client';
import { API_URL, auth, refresh } from './api';

let socket: Socket | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Одно соединение на сессию. Токен берётся при каждом подключении, поэтому после его обновления
 * переподключение идёт уже со свежим. Сервер закрывает соединение при истечении токена, выходе
 * или блокировке — тогда обновляем токен и подключаемся снова; после выхода соединение закрывается.
 */
function getSocket(): Socket | null {
  if (!auth.current?.accessToken) return null;
  if (socket) return socket;
  const s = io(`${API_URL}/ws`, {
    auth: (cb) => cb({ token: auth.current?.accessToken ?? '' }),
    transports: ['websocket'],
    reconnection: true,
  });
  const reconnect = () => {
    if (retryTimer || socket !== s) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void refresh().then((ok) => { if (ok && socket === s && !s.connected) s.connect(); });
    }, 2000);
  };
  s.on('disconnect', (reason) => { if (reason === 'io server disconnect') reconnect(); });
  s.on('connect_error', () => { if (!s.active) reconnect(); });
  socket = s;
  return s;
}

auth.subscribe((session) => {
  if (session || !socket) return;
  socket.disconnect();
  socket = null;
});

/** События по заказу (статус, чат, координаты) — обновляем экран сразу, без ожидания опроса. */
export function useOrderRealtime(orderId: string | undefined) {
  const qc = useQueryClient();
  useEffect(() => {
    const s = orderId ? getSocket() : null;
    if (!s || !orderId) return;
    const join = () => s.emit('subscribe_order', { orderId });
    join();
    s.on('connect', join);
    const onEvent = () => {
      qc.invalidateQueries({ queryKey: ['order', orderId] });
      qc.invalidateQueries({ queryKey: ['orders'] });
    };
    const onChat = () => qc.invalidateQueries({ queryKey: ['chat', orderId] });
    const onTrack = () => qc.invalidateQueries({ queryKey: ['tracking', orderId] });
    s.on('order.event', onEvent);
    s.on('chat.message', onChat);
    s.on('tracking.update', onTrack);
    return () => {
      s.off('connect', join);
      s.off('order.event', onEvent);
      s.off('chat.message', onChat);
      s.off('tracking.update', onTrack);
    };
  }, [orderId, qc]);
}

/** Личные события пользователя (комната user:<id>): новые уведомления обновляют список и счётчик сразу. */
export function useUserRealtime() {
  const qc = useQueryClient();
  useEffect(() => {
    const s = getSocket();
    if (!s) return;
    const onNote = () => qc.invalidateQueries({ queryKey: ['notifications'] });
    s.on('notification', onNote);
    return () => { s.off('notification', onNote); };
  }, [qc]);
}
