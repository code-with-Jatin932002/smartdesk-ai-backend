import type { Server as HttpServer } from 'node:http';
import { createAdapter } from '@socket.io/redis-adapter';
import { Redis } from 'ioredis';
import { Server, type Socket } from 'socket.io';
import { config } from '../config/index.js';
import { logger } from '../config/logger.js';
import { resolveAccessToken } from '../middleware/authenticate.js';
import { verifyAccessToken } from '../modules/auth/token.service.js';
import { canAddInternalNote } from '../modules/rbac/ticket-access.policy.js';
import { loadVisibleTicket } from '../modules/tickets/ticket-access.js';
import type { AuthContext, TenantAuthContext } from '../types/auth.js';

/**
 * Real-time push (Socket.IO). Security model:
 *  - Handshake requires a valid access token (same DB checks as the REST API).
 *  - Each socket only joins its OWN membership room; ticket rooms are joined only after the
 *    same visibility check as GET /tickets/:id. Internal (staff-only) events use a separate room.
 *  - Sockets are disconnected when the access token expires (clients reconnect with a fresh one)
 *    and when a membership is deactivated.
 *  - Payloads are minimal ({ticketId, type}); clients fetch details through the authorised API.
 * With REDIS_URL set, the Redis adapter fans events out across instances.
 */
let io: Server | null = null;

export const memberRoom = (membershipId: string) => `m:${membershipId}`;
const ticketRoom = (ticketId: string, staff: boolean) => `t:${ticketId}${staff ? ':staff' : ''}`;

interface SocketData {
  auth: AuthContext;
}

export function initRealtime(server: HttpServer): Server {
  io = new Server(server, {
    path: '/socket.io',
    cors: { origin: config.corsOrigins, credentials: true },
    serveClient: false,
    maxHttpBufferSize: 16 * 1024,
  });

  if (config.redisUrl && !config.isTest) {
    const pub = new Redis(config.redisUrl, { lazyConnect: false });
    const sub = pub.duplicate();
    pub.on('error', (err: Error) => logger.warn({ err: err.message }, 'socket redis error'));
    sub.on('error', (err: Error) => logger.warn({ err: err.message }, 'socket redis error'));
    io.adapter(createAdapter(pub, sub));
  }

  io.use((socket, next) => {
    const token = (socket.handshake.auth as { token?: unknown }).token;
    if (typeof token !== 'string' || token.length > 4096) return next(new Error('unauthorized'));
    resolveAccessToken(token)
      .then((resolved) => {
        if (!resolved) return next(new Error('unauthorized'));
        (socket.data as SocketData).auth = resolved.auth;
        const exp = verifyAccessToken(token)?.exp;
        if (exp) {
          const ms = exp * 1000 - Date.now();
          const timer = setTimeout(() => socket.disconnect(true), Math.max(0, ms));
          timer.unref();
          socket.on('disconnect', () => clearTimeout(timer));
        }
        next();
      })
      .catch(() => next(new Error('unauthorized')));
  });

  io.on('connection', (socket: Socket) => {
    const { auth } = socket.data as SocketData;
    if (auth.membershipId) void socket.join(memberRoom(auth.membershipId));

    socket.on('ticket:subscribe', (ticketId: unknown, ack?: (r: { ok: boolean }) => void) => {
      const reply = typeof ack === 'function' ? ack : () => undefined;
      if (typeof ticketId !== 'string' || !/^[0-9a-f-]{36}$/i.test(ticketId) || !auth.organizationId) return reply({ ok: false });
      const tenant = auth as TenantAuthContext;
      loadVisibleTicket(tenant, ticketId)
        .then(async ({ ticket, teamIds }) => {
          await socket.join(ticketRoom(ticketId, false));
          if (canAddInternalNote(tenant, ticket, teamIds)) await socket.join(ticketRoom(ticketId, true));
          reply({ ok: true });
        })
        .catch(() => reply({ ok: false }));
    });
    socket.on('ticket:unsubscribe', (ticketId: unknown) => {
      if (typeof ticketId !== 'string') return;
      void socket.leave(ticketRoom(ticketId, false));
      void socket.leave(ticketRoom(ticketId, true));
    });
  });

  logger.info('realtime (socket.io) ready');
  return io;
}

export function emitToMembership(membershipId: string, event: string, payload: unknown): void {
  io?.to(memberRoom(membershipId)).emit(event, payload);
}

/** Public activity goes to everyone watching the ticket; internal activity only to staff. */
export function emitTicketActivity(ticketId: string, payload: { ticketId: string; activityId: string; type: string }, internal: boolean): void {
  io?.to(ticketRoom(ticketId, internal)).emit('ticket:activity', payload);
}

export function disconnectMembership(membershipId: string): void {
  io?.in(memberRoom(membershipId)).disconnectSockets(true);
}

export async function closeRealtime(): Promise<void> {
  if (!io) return;
  await io.close();
  io = null;
}
