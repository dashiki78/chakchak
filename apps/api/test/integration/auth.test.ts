import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Client, testApp } from '../helpers/app.js';
import { migratorClient, purgeAcademies } from '../helpers/db.js';
import { createAcademyFixture, type AcademyFixture } from '../helpers/fixtures.js';

describe('auth: 로그인·세션·CSRF·기기 계정·학생 인/아웃 (AUTH-01/02/03 일부, ADR-006)', () => {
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

  async function teacher(f: AcademyFixture) {
    const c = new Client(app);
    const r = await c.call('POST', '/api/v1/auth/login', {
      email: f.teacher.email,
      password: f.teacher.password,
    });
    expect(r.statusCode).toBe(200);
    return c;
  }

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

  it('기기 계정: 교사가 만들고 → 태블릿 로그인(대기) → 강사 PC에서 학생 인 → 학생 화면 → 아웃 → 대기', async () => {
    const ta = await teacher(fa);
    const created = await ta.call('POST', '/api/v1/devices', {
      name: '태블릿 1',
      loginId: 'tab-a-1',
      password: 'tablet-pass-1',
    });
    expect(created.statusCode, created.body).toBe(201);
    const deviceId = created.json().id as string;
    expect(created.json()).toMatchObject({
      name: '태블릿 1',
      loginId: 'tab-a-1',
      status: 'ACTIVE',
      assignment: null,
    });
    // 같은 아이디는 거부
    const dupe = await ta.call('POST', '/api/v1/devices', {
      name: '다른 이름',
      loginId: 'TAB-A-1',
      password: 'x'.repeat(8),
    });
    expect(dupe.statusCode).toBe(400);

    const tablet = new Client(app);
    const bad = await tablet.call('POST', '/api/v1/auth/device-login', {
      loginId: 'tab-a-1',
      password: 'wrong',
    });
    expect(bad.statusCode).toBe(401);
    const login = await tablet.call('POST', '/api/v1/auth/device-login', {
      loginId: 'tab-a-1',
      password: 'tablet-pass-1',
    });
    expect(login.statusCode, login.body).toBe(200);
    expect(login.json().principal).toEqual({
      kind: 'DEVICE',
      academyId: A,
      deviceId,
      deviceName: '태블릿 1',
    });
    // 할당 전에는 학생 API 불가, 교사 API 불가
    expect((await tablet.call('GET', '/api/v1/learn/ping')).statusCode).toBe(401);
    expect((await tablet.call('GET', '/api/v1/teacher/ping')).statusCode).toBe(401);
    expect((await tablet.call('GET', '/api/v1/me/current-activity')).statusCode).toBe(401);

    // 학생 인 (강사 PC)
    const student = fa.students[0]!;
    const assign = await ta.call('POST', `/api/v1/devices/${deviceId}/assign`, {
      studentId: student.id,
    });
    expect(assign.statusCode, assign.body).toBe(200);
    expect(assign.json().assignment).toMatchObject({
      studentId: student.id,
      studentName: student.name,
    });
    const me = await tablet.call('GET', '/api/v1/auth/me');
    expect(me.json().principal).toEqual({
      kind: 'STUDENT',
      academyId: A,
      deviceId,
      deviceName: '태블릿 1',
      studentId: student.id,
      displayName: student.name,
    });
    expect((await tablet.call('GET', '/api/v1/learn/ping')).json()).toEqual({
      academyId: A,
      studentId: student.id,
    });
    const list = await ta.call('GET', '/api/v1/students');
    expect(
      list.json().students.find((s: { id: string }) => s.id === student.id).assignedDeviceName,
    ).toBe('태블릿 1');

    // 같은 학생을 다른 기기에 인하면 이전 기기는 자동으로 대기
    const second = await ta.call('POST', '/api/v1/devices', {
      name: '태블릿 2',
      loginId: 'tab-a-2',
      password: 'tablet-pass-2',
    });
    const re = await ta.call('POST', `/api/v1/devices/${second.json().id}/assign`, {
      studentId: student.id,
    });
    expect(re.statusCode).toBe(200);
    expect((await tablet.call('GET', '/api/v1/auth/me')).json().principal.kind).toBe('DEVICE');
    expect((await tablet.call('GET', '/api/v1/learn/ping')).statusCode).toBe(401);
    const hist = await admin.query(
      `SELECT release_reason FROM device_assignments WHERE device_id = $1 ORDER BY assigned_at`,
      [deviceId],
    );
    expect(hist.rows.map((r) => r.release_reason)).toEqual(['REASSIGNED']);

    // 다시 인 → 학생 아웃(수업 종료) → 대기, 수행 기록은 남고 할당 이력에 LESSON_END
    await ta.call('POST', `/api/v1/devices/${deviceId}/assign`, { studentId: fa.students[1]!.id });
    expect((await tablet.call('GET', '/api/v1/auth/me')).json().principal.displayName).toBe(
      fa.students[1]!.name,
    );
    const out = await ta.call('POST', `/api/v1/devices/${deviceId}/release`);
    expect(out.statusCode).toBe(200);
    expect(out.json().assignment).toBeNull();
    expect((await tablet.call('GET', '/api/v1/auth/me')).json().principal.kind).toBe('DEVICE');
    const devices = await ta.call('GET', '/api/v1/devices');
    expect(devices.json().devices.map((d: { name: string }) => d.name)).toEqual([
      '태블릿 1',
      '태블릿 2',
    ]);

    // 기기 비활성화 → 세션 철회
    const off = await ta.call('PATCH', `/api/v1/devices/${deviceId}`, { status: 'INACTIVE' });
    expect(off.json().status).toBe('INACTIVE');
    expect((await tablet.call('GET', '/api/v1/auth/me')).statusCode).toBe(401);
    const noLogin = await new Client(app).call('POST', '/api/v1/auth/device-login', {
      loginId: 'tab-a-1',
      password: 'tablet-pass-1',
    });
    expect(noLogin.statusCode).toBe(401);
  });

  it('타 학원 교사는 기기를 보거나 학생을 할당할 수 없고, 태블릿은 타 학원 학생을 받을 수 없다 (AUTH-01)', async () => {
    const ta = await teacher(fa);
    const tb = await teacher(fb);
    const created = await ta.call('POST', '/api/v1/devices', {
      name: '태블릿 3',
      loginId: 'tab-a-3',
      password: 'tablet-pass-3',
    });
    const deviceId = created.json().id as string;
    expect((await tb.call('GET', '/api/v1/devices')).json().devices).toEqual([]);
    expect(
      (
        await tb.call('POST', `/api/v1/devices/${deviceId}/assign`, {
          studentId: fb.students[0]!.id,
        })
      ).statusCode,
    ).toBe(404);
    expect((await tb.call('POST', `/api/v1/devices/${deviceId}/release`)).statusCode).toBe(404);
    // A 교사가 B 학생을 A 기기에 할당 → 학생 404
    expect(
      (
        await ta.call('POST', `/api/v1/devices/${deviceId}/assign`, {
          studentId: fb.students[0]!.id,
        })
      ).statusCode,
    ).toBe(404);
    // 태블릿은 할당 명령을 내릴 수 없다
    const tablet = new Client(app);
    await tablet.call('POST', '/api/v1/auth/device-login', {
      loginId: 'tab-a-3',
      password: 'tablet-pass-3',
    });
    expect(
      (
        await tablet.call('POST', `/api/v1/devices/${deviceId}/assign`, {
          studentId: fa.students[0]!.id,
        })
      ).statusCode,
    ).toBe(401);
    expect((await tablet.call('GET', '/api/v1/devices')).statusCode).toBe(401);
  });
});
