import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from 'fastify';

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
import { buildApp } from '../../src/app.js';
import { loadEnv } from '../../src/config/env.js';
import { createPool } from '../../src/db/pool.js';
import { CSRF_HEADER, CSRF_HEADER_VALUE } from '../../src/auth/plugin.js';

export async function testApp(): Promise<FastifyInstance> {
  const env = loadEnv();
  const pool = createPool(env.DATABASE_URL_APP, 2);
  const app = await buildApp({ env, pool });
  app.addHook('onClose', async () => {
    await pool.end();
  });
  await app.ready();
  return app;
}

/** 쿠키 jar를 흉내 내는 간단한 클라이언트. 변경 요청에는 CSRF 헤더를 자동으로 붙인다. */
export class Client {
  private cookies = new Map<string, string>();
  constructor(
    private readonly app: FastifyInstance,
    private readonly withCsrf = true,
  ) {}

  async call(method: Method, url: string, body?: unknown, headers: Record<string, string> = {}) {
    const h: Record<string, string> = { ...headers };
    if (this.cookies.size) h.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    if (this.withCsrf && method !== 'GET') h[CSRF_HEADER] = CSRF_HEADER_VALUE;
    const opts: InjectOptions =
      body !== undefined
        ? { method, url, headers: h, payload: body as NonNullable<InjectOptions['payload']> }
        : { method, url, headers: h };
    const res: LightMyRequestResponse = await this.app.inject(opts);
    this.absorb(res);
    return res;
  }

  private absorb(res: LightMyRequestResponse) {
    for (const c of res.cookies) {
      if (c.expires && c.expires.getTime() < Date.now()) this.cookies.delete(c.name);
      else this.cookies.set(c.name, c.value);
    }
  }

  hasCookie(name: string): boolean {
    return this.cookies.has(name);
  }

  /** WebSocket 등 inject 밖에서 같은 세션으로 접속할 때 */
  cookieHeader(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }
}
