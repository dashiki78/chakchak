import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  DEVICE_COOKIE,
  MEMBER_COOKIE,
  clearAuthCookies,
  cookieOptions,
  requireMember,
  requireStudent,
} from '../auth/plugin.js';
import {
  loginDevice,
  loginMember,
  revokeDeviceSession,
  revokeMemberSession,
} from '../auth/sessions.js';
import { errors } from '../errors.js';
import type { Principal } from '../auth/principal.js';

const loginBody = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1),
  academyId: z.string().uuid().optional(),
});

const deviceLoginBody = z.object({
  loginId: z.string().trim().min(2).max(64),
  password: z.string().min(1),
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

  /** 태블릿 기기 계정 로그인 (ADR-006). 학생 로그인은 없다. */
  app.post('/api/v1/auth/device-login', async (req, reply) => {
    const body = deviceLoginBody.parse(req.body);
    const { token, expiresAt, principal } = await loginDevice(app.pool, {
      ...body,
      userAgent: req.headers['user-agent'],
    });
    reply.setCookie(DEVICE_COOKIE, token, cookieOptions(app, expiresAt));
    return { principal: publicPrincipal(principal) };
  });

  app.post('/api/v1/auth/logout', async (req, reply) => {
    const p = req.principal;
    if (p?.kind === 'MEMBER') {
      await revokeMemberSession(app.pool, p.sessionId);
      app.realtime.dropMemberSession(p.sessionId);
    } else if (p) {
      await revokeDeviceSession(app.pool, p.deviceSessionId);
      app.realtime.dropDeviceSession(p.deviceSessionId);
    }
    clearAuthCookies(app, reply);
    return { ok: true };
  });

  /** 현재 로그인 정보. 교사·원장·기기(대기)·학생(할당됨) 공통. 태블릿은 이 값을 주기적으로 확인해 화면을 바꾼다. */
  app.get('/api/v1/auth/me', async (req) => {
    if (!req.principal) throw errors.unauthenticated();
    return { principal: publicPrincipal(req.principal) };
  });

  // 역할 가드 동작 확인용 최소 엔드포인트
  app.get('/api/v1/teacher/ping', async (req) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    return { academyId: p.academyId, role: p.role };
  });
  app.get('/api/v1/learn/ping', async (req) => {
    const p = requireStudent(req);
    return { academyId: p.academyId, studentId: p.studentId };
  });
}

export function publicPrincipal(p: Principal) {
  switch (p.kind) {
    case 'MEMBER':
      return {
        kind: p.kind,
        academyId: p.academyId,
        membershipId: p.membershipId,
        role: p.role,
        displayName: p.displayName,
        email: p.email,
      };
    case 'DEVICE':
      return {
        kind: p.kind,
        academyId: p.academyId,
        deviceId: p.deviceId,
        deviceName: p.deviceName,
      };
    case 'STUDENT':
      return {
        kind: p.kind,
        academyId: p.academyId,
        deviceId: p.deviceId,
        deviceName: p.deviceName,
        studentId: p.studentId,
        displayName: p.displayName,
      };
  }
}
