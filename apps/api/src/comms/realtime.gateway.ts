import { Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConnectedSocket, MessageBody, type OnGatewayConnection, type OnGatewayInit, SubscribeMessage, WebSocketGateway, WebSocketServer } from '@nestjs/websockets';
import type { Namespace, Server, Socket } from 'socket.io';
import type { AccessTokenPayload } from '../auth/session.service';
import { SessionService } from '../auth/session.service';
import { OrderCore } from '../orders/order-core';

/**
 * События в реальном времени (ТЗ §18: WebSocket): уведомления, новое предложение, сообщения чата, движение техники.
 * Подключение: socket.io на /ws, токен доступа в auth.token. Комнаты: user:{id} и order:{id} (только участникам заказа).
 */
@WebSocketGateway({ namespace: '/ws', cors: { origin: true } })
export class RealtimeGateway implements OnGatewayConnection, OnGatewayInit {
  private readonly logger = new Logger(RealtimeGateway.name);
  @WebSocketServer() server!: Server;

  constructor(
    private readonly jwt: JwtService,
    private readonly sessions: SessionService,
    private readonly core: OrderCore,
  ) {}

  /**
   * Проверка токена — до установки соединения (middleware Socket.IO): клиент получает «connect» только
   * после успешной проверки, поэтому подписка сразу после подключения не теряется (раньше была гонка).
   */
  afterInit(server: Namespace): void {
    server.use((socket, next) => {
      const token = String((socket.handshake.auth as { token?: string } | undefined)?.token ?? '');
      this.jwt
        .verifyAsync<AccessTokenPayload & { exp?: number }>(token)
        .then(async (payload) => {
          if ((await this.sessions.isActive(payload.sid, payload.sub)) !== 'ok') throw new Error('session');
          socket.data['userId'] = payload.sub;
          socket.data['sid'] = payload.sid;
          socket.data['exp'] = payload.exp ?? 0;
          next();
        })
        .catch(() => next(new Error('unauthorized')));
    });
  }

  async handleConnection(client: Socket): Promise<void> {
    const userId = client.data['userId'] as string | undefined;
    if (!userId) {
      client.disconnect(true);
      return;
    }
    // Токен доступа короткий: по его истечении соединение закрывается, клиент подключается заново со свежим.
    const ms = Number(client.data['exp']) * 1000 - Date.now();
    const timer = setTimeout(() => client.disconnect(true), Math.max(ms, 0));
    timer.unref?.();
    client.on('disconnect', () => clearTimeout(timer));
    await client.join(`user:${userId}`);
  }

  @SubscribeMessage('subscribe_order')
  async subscribeOrder(@ConnectedSocket() client: Socket, @MessageBody() body: { orderId?: string }): Promise<{ ok: boolean }> {
    const userId = client.data['userId'] as string | undefined;
    if (!userId || !body?.orderId || !(await this.sessionValid(client.data))) return { ok: false };
    try {
      if (!(await this.hasAccess(body.orderId, userId))) return { ok: false };
      await client.join(`order:${body.orderId}`);
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }

  /**
   * Права проверяются при каждой доставке, а не только при подписке (С-3 аудита): после выхода из аккаунта,
   * блокировки пользователя или сотрудника, снятия машиниста с заказа событие не уходит — соединение закрывается
   * (сессия недействительна) или выводится из комнаты заказа (нет доступа к заказу).
   */
  toUser(userId: string, event: string, data: unknown): void {
    void this.deliver(`user:${userId}`, event, data, async () => true);
  }

  toOrder(orderId: string, event: string, data: unknown): void {
    const cache = new Map<string, Promise<boolean>>();
    void this.deliver(`order:${orderId}`, event, data, (uid) => {
      if (!cache.has(uid)) cache.set(uid, this.hasAccess(orderId, uid).catch(() => false));
      return cache.get(uid) as Promise<boolean>;
    });
  }

  private async deliver(room: string, event: string, data: unknown, canSee: (userId: string) => Promise<boolean>): Promise<void> {
    if (!this.server) return;
    try {
      const sockets = await this.server.in(room).fetchSockets();
      const sessions = new Map<string, Promise<boolean>>();
      await Promise.all(sockets.map(async (s) => {
        const sid = String(s.data['sid'] ?? '');
        if (!sessions.has(sid)) sessions.set(sid, this.sessionValid(s.data));
        if (!(await sessions.get(sid))) {
          s.disconnect(true);
          return;
        }
        if (!(await canSee(String(s.data['userId'])))) {
          s.leave(room);
          return;
        }
        s.emit(event, data);
      }));
    } catch (e) {
      this.logger.warn(`Доставка события ${event} в ${room} не удалась: ${(e as Error).message}`);
    }
  }

  private async sessionValid(d: Record<string, unknown>): Promise<boolean> {
    const userId = d['userId'] as string | undefined;
    const sid = d['sid'] as string | undefined;
    if (!userId || !sid || Number(d['exp']) * 1000 <= Date.now()) return false;
    return (await this.sessions.isActive(sid, userId).catch(() => 'revoked')) === 'ok';
  }

  private async hasAccess(orderId: string, userId: string): Promise<boolean> {
    const p = await this.core.participant(orderId, userId);
    return p.customer || p.operator || p.staffRole !== null;
  }
}
