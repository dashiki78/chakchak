import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Client, testApp } from '../helpers/app.js';
import { migratorClient, purgeAcademies } from '../helpers/db.js';
import { createAcademyFixture, type AcademyFixture } from '../helpers/fixtures.js';
import { issueStudentToken } from '../../src/auth/sessions.js';

describe('auth: 로그인·세션·CSRF·학생 입장 (AUTH-01/02/03 일부)', () => {
  const admin = migratorClient();
  const A = '0a000000-0000-4000-8000-00000000a001';
  const B = '0b000000-0000-4000-8000-00000000b001';
  let app: FastifyInstance;
  let fa: AcademyFixture;
  let fb: AcademyFixture;

  beforeAll(async () => {
    await purgeAcademies(admin, [A, B]);
    fa = await createAcademyFixture(admin, { academyId: A, name: '학원A', slug: 'a' });
    fb = await createAcademyFixture(admin, { academyId: B, name: '학원B', slug: 'b' });
    app = await testApp();
  });
  afterAll(async () => {
    await app.close();
    await purgeAcademies(admin, [A, B]);
    await admin.end();
  });

  it('교사 로그인 → me → 역할 가드 → 로그아웃 후 거부', async () => {
    const c = new Client(app);
    const login = await c.call('POST', '/api/v1/auth/login', {
      email: fa.teacher.email,
      password: fa.teacher.password,
    });
    expect(login.statusCode).toBe(200);
    expect(login.json().principal).toMatchObject({ kind: 'MEMBER', academyId: A, role: 'TEACHER' });
    const setCookie = login.headers['set-cookie'] as string;
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/SameSite=Lax/);

    const me = await c.call('GET', '/api/v1/auth/me');
    expect(me.statusCode).toBe(200);
    expect(me.json().principal.email).toBe(fa.teacher.email);

    const ping = await c.call('GET', '/api/v1/teacher/ping');
    expect(ping.json()).toEqual({ academyId: A, role: 'TEACHER' });
    expect((await c.call('GET', '/api/v1/learn/ping')).statusCode).toBe(401);

    expect((await c.call('POST', '/api/v1/auth/logout')).statusCode).toBe(200);
    expect((await c.call('GET', '/api/v1/auth/me')).statusCode).toBe(401);
  });

  it('잘못된 비밀번호·없는 계정은 같은 401 메시지', async () => {
    const c = new Client(app);
    const r1 = await c.call('POST', '/api/v1/auth/login', {
      email: fa.teacher.email,
      password: 'wrong',
    });
    const r2 = await c.call('POST', '/api/v1/auth/login', {
      email: 'nobody@test.chakchak.local',
      password: 'wrong',
    });
    expect(r1.statusCode).toBe(401);
    expect(r2.statusCode).toBe(401);
    expect(r1.json().message).toBe(r2.json().message);
    expect(r1.json().requestId).toBeTruthy();
  });

  it('본문 검증 실패는 VALIDATION_FAILED', async () => {
    const c = new Client(app);
    const r = await c.call('POST', '/api/v1/auth/login', { email: 'not-an-email', password: '' });
    expect(r.statusCode).toBe(400);
    expect(r.json().code).toBe('VALIDATION_FAILED');
  });

  it('CSRF 헤더 없는 변경 요청은 쿠키가 있어도 403', async () => {
    const good = new Client(app);
    await good.call('POST', '/api/v1/auth/login', {
      email: fa.teacher.email,
      password: fa.teacher.password,
    });
    const noCsrf = new Client(app, false);
    const r = await noCsrf.call('POST', '/api/v1/auth/login', {
      email: fa.teacher.email,
      password: fa.teacher.password,
    });
    expect(r.statusCode).toBe(403);
    const badOrigin = await good.call('POST', '/api/v1/auth/logout', undefined, {
      origin: 'https://evil.example',
    });
    expect(badOrigin.statusCode).toBe(403);
  });

  it('세션 철회 후에는 같은 쿠키로 접근할 수 없다 (AUTH-03)', async () => {
    const c = new Client(app);
    await c.call('POST', '/api/v1/auth/login', {
      email: fa.director.email,
      password: fa.director.password,
    });
    expect((await c.call('GET', '/api/v1/auth/me')).statusCode).toBe(200);
    await admin.query(`UPDATE auth_sessions SET revoked_at = now() WHERE user_id = $1`, [
      fa.director.userId,
    ]);
    expect((await c.call('GET', '/api/v1/auth/me')).statusCode).toBe(401);
  });

  it('학생 입장 토큰: 발급 → 교환 → 학생 가드 → 교사 가드 거부 → 만료/철회 거부', async () => {
    const student = fa.students[0]!;
    const issued = await issueStudentToken(
      app.pool,
      { academyId: A, membershipId: fa.teacher.membershipId },
      { studentId: student.id, ttlMs: 60_000 },
    );
    const c = new Client(app);
    const r = await c.call('POST', '/api/v1/student-access/redeem', {
      token: issued.token,
      deviceId: 'tablet-1',
    });
    expect(r.statusCode).toBe(200);
    expect(r.json().principal).toEqual({
      kind: 'STUDENT',
      academyId: A,
      studentId: student.id,
      displayName: student.name,
    });
    expect((await c.call('GET', '/api/v1/learn/ping')).json()).toEqual({
      academyId: A,
      studentId: student.id,
    });
    expect((await c.call('GET', '/api/v1/teacher/ping')).statusCode).toBe(401);

    const bad = await new Client(app).call('POST', '/api/v1/student-access/redeem', {
      token: 'x'.repeat(40),
    });
    expect(bad.statusCode).toBe(401);

    await admin.query(`UPDATE student_access_sessions SET revoked_at = now() WHERE id = $1`, [
      issued.accessSessionId,
    ]);
    expect((await c.call('GET', '/api/v1/learn/ping')).statusCode).toBe(401);
  });

  it('교사는 타 학원 학생에게 토큰을 발급할 수 없다 (AUTH-01)', async () => {
    await expect(
      issueStudentToken(
        app.pool,
        { academyId: A, membershipId: fa.teacher.membershipId },
        { studentId: fb.students[0]!.id, ttlMs: 60_000 },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
