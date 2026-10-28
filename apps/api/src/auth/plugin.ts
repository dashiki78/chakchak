import fp from 'fastify-plugin';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { allowedOrigins } from '../config/env.js';
import { errors } from '../errors.js';
import type { MemberPrincipal, Principal, StudentPrincipal } from './principal.js';
import { resolveDeviceSession, resolveMemberSession } from './sessions.js';

export const MEMBER_COOKIE = 'chakchak_session';
export const DEVICE_COOKIE = 'chakchak_device';
export const CSRF_HEADER = 'x-requested-with';
export const CSRF_HEADER_VALUE = 'chakchak';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

declare module 'fastify' {
  interface FastifyRequest {
    principal: Principal | null;
  }
}

/**
 * 모든 요청에서 쿠키를 읽어 principal을 결정한다. 인증 실패는 여기서 던지지 않고 null로 둔다.
 * 변경 요청(POST/PUT/PATCH/DELETE)은 CSRF 헤더와 Origin을 검사한다. 쿠키만으로는 통과하지 않는다.
 * 기기 쿠키는 현재 할당에 따라 STUDENT 또는 DEVICE principal이 된다(ADR-006).
 */
export const authPlugin = fp(async (app: FastifyInstance) => {
  const origins = new Set(allowedOrigins(app.env));

  app.decorateRequest('principal', null);

  app.addHook('onRequest', async (req) => {
    if (!SAFE_METHODS.has(req.method)) {
      const origin = req.headers.origin;
      if (origin && !origins.has(origin))
        throw errors.forbidden('허용되지 않은 출처의 요청입니다.');
      if (req.headers[CSRF_HEADER] !== CSRF_HEADER_VALUE) {
        throw errors.forbidden('요청 헤더가 올바르지 않습니다. (X-Requested-With)');
      }
    }

    const memberToken = req.cookies[MEMBER_COOKIE];
    if (memberToken) {
      req.principal = await resolveMemberSession(app.pool, memberToken);
      if (req.principal) return;
    }
    const deviceToken = req.cookies[DEVICE_COOKIE];
    if (deviceToken) {
      req.principal = await resolveDeviceSession(app.pool, deviceToken);
    }
  });
});

export function cookieOptions(app: FastifyInstance, expires: Date) {
  return {
    path: '/',
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: app.env.NODE_ENV === 'production',
    expires,
  };
}

export function requireMember(
  req: FastifyRequest,
  roles?: ReadonlyArray<MemberPrincipal['role']>,
): MemberPrincipal {
  const p = req.principal;
  if (!p || p.kind !== 'MEMBER') throw errors.unauthenticated();
  if (roles && !roles.includes(p.role)) throw errors.forbidden();
  return p;
}

/** 학생이 할당된 태블릿만 통과. 할당이 없는 기기는 401(대기 화면으로 안내). */
export function requireStudent(req: FastifyRequest): StudentPrincipal {
  const p = req.principal;
  if (!p || p.kind !== 'STUDENT')
    throw errors.unauthenticated(
      p?.kind === 'DEVICE'
        ? '이 태블릿에 아직 학생이 할당되지 않았습니다.'
        : '태블릿 로그인 정보가 없거나 만료되었습니다.',
    );
  return p;
}

export function clearAuthCookies(app: FastifyInstance, reply: FastifyReply): void {
  reply.clearCookie(MEMBER_COOKIE, { path: '/' });
  reply.clearCookie(DEVICE_COOKIE, { path: '/' });
  void app;
}
