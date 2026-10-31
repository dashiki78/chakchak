import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import { randomUUID } from 'node:crypto';
import { ZodError } from 'zod';
import type { Pool } from 'pg';
import type { ApiErrorBody } from '@chakchak/contracts';
import { AppError } from './errors.js';
import { allowedOrigins, type Env } from './config/env.js';
import { authPlugin } from './auth/plugin.js';
import { authRoutes } from './routes/auth.js';
import { assetRoutes } from './routes/assets.js';
import { textbookRoutes } from './routes/textbooks.js';
import { blockRoutes } from './routes/blocks.js';
import { inkRoutes } from './routes/ink.js';
import { learnRoutes } from './routes/learn.js';
import { deviceRoutes } from './routes/devices.js';
import { sessionRoutes } from './routes/sessions.js';
import { planRoutes } from './routes/plans.js';
import { setUnitRoutes } from './routes/set-units.js';
import { RealtimeRegistry } from './realtime/registry.js';
import { realtimeRoutes } from './realtime/ws.js';
import { fallbackRoutes } from './routes/fallback.js';
import { directorRoutes } from './routes/director.js';
import { helpRoutes } from './routes/help.js';
import { ObjectStorage } from './storage/s3.js';

export interface AppDeps {
  env: Env;
  pool: Pool;
  storage?: ObjectStorage;
}

export async function buildApp({ env, pool, storage }: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    genReqId: () => randomUUID(),
    logger: {
      level: env.NODE_ENV === 'test' ? 'warn' : 'info',
      // 사용자 자료·비밀값은 로그에 남기지 않는다.
      redact: ['req.headers.cookie', 'req.headers.authorization', 'res.headers["set-cookie"]'],
      ...(env.NODE_ENV === 'development' ? { transport: { target: 'pino-pretty' } } : {}),
    },
    bodyLimit: 1024 * 1024, // JSON 1MB. 바이너리는 객체 저장소로 직접 전송.
    trustProxy: false,
  });

  app.decorate('pool', pool);
  app.decorate('env', env);
  const realtime = new RealtimeRegistry();
  app.decorate('realtime', realtime);
  app.addHook('onClose', async () => realtime.closeAll());
  const store = storage ?? new ObjectStorage(env);
  app.decorate('storage', store);
  // private 버킷·브라우저 직접 업로드 CORS. 로컬 개발·테스트 환경에서 멱등하게 보장한다.
  await store.ensureBucket(allowedOrigins(env));

  await app.register(cookie, { secret: env.SESSION_SECRET });
  await app.register(websocket, { options: { maxPayload: 1024 * 1024 } });
  await app.register(cors, {
    origin: allowedOrigins(env),
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'X-Requested-With', 'Idempotency-Key'],
  });

  app.setErrorHandler((raw: unknown, req, reply) => {
    const err = raw as Error & { statusCode?: number };
    const requestId = req.id;
    let body: ApiErrorBody;
    let status: number;

    if (err instanceof AppError) {
      status = err.status;
      body = { code: err.code, message: err.message, requestId, retryable: err.retryable };
      if (err.details !== undefined) body.details = err.details;
    } else if (err instanceof ZodError) {
      status = 400;
      body = {
        code: 'VALIDATION_FAILED',
        message: '입력값이 올바르지 않습니다.',
        requestId,
        retryable: false,
        details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      };
    } else if (typeof err.statusCode === 'number' && err.statusCode < 500) {
      // fastify 자체 4xx (본문 크기 초과, JSON 파싱 실패 등)
      status = err.statusCode;
      body = {
        code: err.statusCode === 413 ? 'PAYLOAD_TOO_LARGE' : 'VALIDATION_FAILED',
        message: err.statusCode === 413 ? '요청이 너무 큽니다.' : '요청 형식이 올바르지 않습니다.',
        requestId,
        retryable: false,
      };
    } else {
      status = 500;
      req.log.error({ err, requestId }, 'unhandled error');
      body = {
        code: 'INTERNAL',
        message: '서버 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.',
        requestId,
        retryable: true,
      };
    }
    reply.status(status).send(body);
  });

  app.setNotFoundHandler((req, reply) => {
    const body: ApiErrorBody = {
      code: 'NOT_FOUND',
      message: '요청한 경로가 없습니다.',
      requestId: req.id,
      retryable: false,
    };
    reply.status(404).send(body);
  });

  await app.register(authPlugin);
  await app.register(authRoutes);
  await app.register(assetRoutes);
  await app.register(textbookRoutes);
  await app.register(blockRoutes);
  await app.register(inkRoutes);
  await app.register(learnRoutes);
  await app.register(deviceRoutes);
  await app.register(sessionRoutes);
  await app.register(planRoutes);
  await app.register(setUnitRoutes);
  await app.register(realtimeRoutes);
  await app.register(helpRoutes);
  await app.register(fallbackRoutes);
  await app.register(directorRoutes);

  app.get('/api/v1/health', async () => {
    const r = await pool.query<{ ok: number }>('select 1 as ok');
    return { ok: r.rows[0]?.ok === 1, db: 'ok', time: new Date().toISOString() };
  });

  return app;
}

declare module 'fastify' {
  interface FastifyInstance {
    pool: Pool;
    env: Env;
    storage: ObjectStorage;
    realtime: RealtimeRegistry;
  }
}
