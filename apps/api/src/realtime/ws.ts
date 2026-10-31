import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import { randomUUID } from 'node:crypto';
import { ZodError } from 'zod';
import {
  RealtimeClientMessage,
  type ErrorCode,
  type RealtimeServerEvent,
} from '@chakchak/contracts';
import { allowedOrigins } from '../config/env.js';
import { tenantOf, type Principal } from '../auth/principal.js';
import { withTenantTx } from '../db/tenant.js';
import { AppError, errors } from '../errors.js';
import { applyInkOperations, assertCanReadDocument } from '../ink/apply.js';
import { assertSessionAccess } from '../routes/sessions.js';
import type { Conn } from './registry.js';

const PING_MS = 25_000;
const PONG_TIMEOUT_MS = 60_000;
const MAX_MESSAGE_BYTES = 1024 * 1024;

function send(socket: WebSocket, event: RealtimeServerEvent): void {
  if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(event));
}

function toError(e: unknown, eventId: string | null): RealtimeServerEvent {
  if (e instanceof AppError)
    return {
      type: 'error',
      eventId,
      code: e.code,
      message: e.message,
      retryable: e.retryable,
      ...(e.details !== undefined ? { details: e.details } : {}),
    };
  if (e instanceof ZodError)
    return {
      type: 'error',
      eventId,
      code: 'VALIDATION_FAILED',
      message: '메시지 형식이 올바르지 않습니다.',
      retryable: false,
    };
  const code: ErrorCode = 'INTERNAL';
  return { type: 'error', eventId, code, message: '서버 오류가 발생했습니다.', retryable: true };
}

/**
 * 구독 권한 (04 §5: 연결 인증만으로 구독 권한이 생기지 않는다).
 * session:<id> 교사·원장(담당), student:<id> 본인 또는 교사, ink:<id> 읽기 권한자, device:<id> 그 기기 또는 교사.
 * 돌려주는 값은 채널 cursor(ink 문서의 latest_seq) 또는 null.
 */
async function authorizeChannel(
  app: FastifyInstance,
  p: Principal,
  channel: string,
): Promise<number | null> {
  const [kind, id] = channel.split(':', 2);
  if (!kind || !id) throw errors.validation({ channel }, '채널 형식이 올바르지 않습니다.');
  if (kind === 'device') {
    if (p.kind !== 'MEMBER' && p.deviceId !== id)
      throw errors.notFound('구독할 수 없는 채널입니다.');
    if (p.kind === 'MEMBER') {
      const ok = await withTenantTx(app.pool, tenantOf(p), (c) =>
        c.query(`SELECT 1 FROM devices WHERE id = $1`, [id]),
      );
      if (!ok.rowCount) throw errors.notFound('구독할 수 없는 채널입니다.');
    }
    return null;
  }
  if (p.kind === 'DEVICE') throw errors.notFound('학생이 할당되지 않은 태블릿입니다.');
  if (kind === 'session') {
    if (p.kind !== 'MEMBER') throw errors.notFound('구독할 수 없는 채널입니다.');
    await withTenantTx(app.pool, tenantOf(p), async (c) => {
      const r = await c.query<{ class_id: string; teacher_membership_id: string }>(
        `SELECT class_id, teacher_membership_id FROM lesson_sessions WHERE id = $1`,
        [id],
      );
      if (!r.rows[0]) throw errors.notFound('수업을 찾을 수 없습니다.');
      await assertSessionAccess(c, p, r.rows[0]);
    });
    return null;
  }
  if (kind === 'student') {
    if (p.kind === 'STUDENT') {
      if (p.studentId !== id) throw errors.notFound('구독할 수 없는 채널입니다.');
      return null;
    }
    const ok = await withTenantTx(app.pool, tenantOf(p), (c) =>
      c.query(`SELECT 1 FROM students WHERE id = $1`, [id]),
    );
    if (!ok.rowCount) throw errors.notFound('학생을 찾을 수 없습니다.');
    return null;
  }
  if (kind === 'ink') {
    const doc = await withTenantTx(app.pool, tenantOf(p), (c) => assertCanReadDocument(c, p, id));
    return Number(doc.latest_seq);
  }
  throw errors.validation({ channel }, '알 수 없는 채널입니다.');
}

/** 학생 기기의 현재 수업 ID (presence 방송용). */
async function sessionOfDevice(app: FastifyInstance, p: Principal): Promise<string | null> {
  if (p.kind !== 'STUDENT') return null;
  const r = await withTenantTx(app.pool, tenantOf(p), (c) =>
    c.query<{ session_id: string | null }>(
      `SELECT session_id FROM device_assignments WHERE id = $1`,
      [p.assignmentId],
    ),
  );
  return r.rows[0]?.session_id ?? null;
}

async function touchDevice(app: FastifyInstance, p: Principal): Promise<void> {
  if (p.kind === 'MEMBER') return;
  await withTenantTx(app.pool, { kind: 'SYSTEM', academyId: p.academyId }, (c) =>
    c.query(`UPDATE devices SET last_seen_at = now() WHERE id = $1`, [p.deviceId]),
  ).catch(() => undefined);
}

export async function realtimeRoutes(app: FastifyInstance): Promise<void> {
  const origins = new Set(allowedOrigins(app.env));

  /**
   * /api/v1/realtime. upgrade 전 onRequest 훅(authPlugin)이 principal을 채운다. 미인증·Origin 불일치는 연결을 거부한다.
   */
  app.get('/api/v1/realtime', { websocket: true }, (socket, req) => {
    const p = req.principal;
    const origin = req.headers.origin;
    if (!p) {
      socket.close(4401, 'unauthenticated');
      return;
    }
    if (origin && !origins.has(origin)) {
      socket.close(4403, 'origin');
      return;
    }
    const conn: Conn = {
      id: randomUUID(),
      socket,
      principal: p,
      channels: new Set(),
      lastPongAt: Date.now(),
    };
    app.realtime.add(conn);
    send(socket, { type: 'hello', principalKind: p.kind, serverTime: new Date().toISOString() });

    let sessionId: string | null = null;
    const presence = async (online: boolean) => {
      if (p.kind !== 'STUDENT') return;
      if (sessionId === null) sessionId = await sessionOfDevice(app, p).catch(() => null);
      app.realtime.publish(`session:${sessionId ?? ''}`, {
        type: 'presence.changed',
        sessionId,
        studentId: p.studentId,
        deviceId: p.deviceId,
        online,
        at: new Date().toISOString(),
      });
    };
    void touchDevice(app, p);
    void presence(true);

    const ping = setInterval(() => {
      if (Date.now() - conn.lastPongAt > PONG_TIMEOUT_MS) {
        socket.close(4000, 'pong-timeout');
        return;
      }
      send(socket, { type: 'ping', at: Date.now() });
    }, PING_MS);

    socket.on('message', (raw, isBinary) => {
      void (async () => {
        let eventId: string | null = null;
        try {
          if (isBinary) throw errors.validation({}, '텍스트 메시지만 받습니다.');
          const text = raw.toString();
          if (text.length > MAX_MESSAGE_BYTES)
            throw new AppError('PAYLOAD_TOO_LARGE', '메시지가 너무 큽니다.');
          const msg = RealtimeClientMessage.parse(JSON.parse(text));
          if (msg.type === 'pong') {
            conn.lastPongAt = Date.now();
            void touchDevice(app, p);
            return;
          }
          eventId = msg.eventId;
          if (msg.type === 'subscribe') {
            const cursor = await authorizeChannel(app, p, msg.channel);
            conn.channels.add(msg.channel);
            send(socket, { type: 'subscribed', eventId, channel: msg.channel, cursor });
            return;
          }
          if (msg.type === 'unsubscribe') {
            conn.channels.delete(msg.channel);
            send(socket, { type: 'unsubscribed', eventId, channel: msg.channel });
            return;
          }
          if (msg.type === 'ink.operations') {
            if (p.kind === 'DEVICE')
              throw errors.unauthenticated('학생이 할당되지 않은 태블릿입니다.');
            const body = {
              layerId: msg.layerId,
              clientId: msg.clientId,
              operations: msg.operations,
            };
            const result = await withTenantTx(app.pool, tenantOf(p), (c) =>
              applyInkOperations(c, p, msg.documentId, body),
            );
            send(socket, { type: 'ink.ack', eventId, documentId: msg.documentId, ...result.ack });
            app.realtime.afterInkCommit(p, msg.documentId, body, result, conn);
          }
        } catch (e) {
          if (!(e instanceof AppError) && !(e instanceof ZodError))
            req.log.error({ err: e }, 'realtime message error');
          send(socket, toError(e, eventId));
        }
      })();
    });

    socket.on('close', () => {
      clearInterval(ping);
      app.realtime.remove(conn);
      void presence(false);
    });
    socket.on('error', () => {
      clearInterval(ping);
      app.realtime.remove(conn);
    });
  });
}
