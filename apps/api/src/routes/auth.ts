import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  MEMBER_COOKIE,
  STUDENT_COOKIE,
  clearAuthCookies,
  cookieOptions,
  requireMember,
  requireStudent,
} from '../auth/plugin.js';
import { loginMember, redeemStudentToken, revokeMemberSession } from '../auth/sessions.js';
import { errors } from '../errors.js';
import type { Principal } from '../auth/principal.js';

const loginBody = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1),
  academyId: z.string().uuid().optional(),
});

const redeemBody = z.object({
  token: z.string().min(16).max(128),
  deviceId: z.string().min(1).max(128).optional(),
});

export async function authRoutes(app: FastifyInstance): Promise<void> {
  app.post('/api/v1/auth/login', async (req, reply) => {
    const body = loginBody.parse(req.body);
    const { token, expiresAt, principal } = await loginMember(app.pool, {
      ...body,
      userAgent: req.headers['user-agent'],
    });
    reply.setCookie(MEMBER_COOKIE, token, cookieOptions(app, expiresAt));
    return { principal: publicPrincipal(principal) };
  });

  app.post('/api/v1/auth/logout', async (req, reply) => {
    if (req.principal?.kind === 'MEMBER')
      await revokeMemberSession(app.pool, req.principal.sessionId);
    clearAuthCookies(app, reply);
    return { ok: true };
  });

  /** 현재 로그인 정보. 교사·원장·학생 공통. */
  app.get('/api/v1/auth/me', async (req) => {
    if (!req.principal) throw errors.unauthenticated();
    return { principal: publicPrincipal(req.principal) };
  });

  /** 학생 입장 토큰 교환 → 학생 쿠키 발급. 토큰 만료 시각까지 유효하다. */
  app.post('/api/v1/student-access/redeem', async (req, reply) => {
    const body = redeemBody.parse(req.body);
    const principal = await redeemStudentToken(app.pool, body);
    if (!principal) throw errors.unauthenticated('입장 코드가 올바르지 않거나 만료되었습니다.');
    const expiresAt = principal.expiresAt;
    reply.setCookie(STUDENT_COOKIE, body.token, cookieOptions(app, expiresAt));
    return { principal: publicPrincipal(principal) };
  });

  // 역할 가드 동작 확인용 최소 엔드포인트 (실제 자원 API는 M1에서 추가)
  app.get('/api/v1/teacher/ping', async (req) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    return { academyId: p.academyId, role: p.role };
  });
  app.get('/api/v1/learn/ping', async (req) => {
    const p = requireStudent(req);
    return { academyId: p.academyId, studentId: p.studentId };
  });
}

function publicPrincipal(p: Principal) {
  return p.kind === 'MEMBER'
    ? {
        kind: p.kind,
        academyId: p.academyId,
        membershipId: p.membershipId,
        role: p.role,
        displayName: p.displayName,
        email: p.email,
      }
    : { kind: p.kind, academyId: p.academyId, studentId: p.studentId, displayName: p.displayName };
}
