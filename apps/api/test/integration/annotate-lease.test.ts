import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { RealtimeServerEvent } from '@chakchak/contracts';
import { Client, testApp } from '../helpers/app.js';
import { migratorClient, purgeAcademies } from '../helpers/db.js';
import { createAcademyFixture, type AcademyFixture } from '../helpers/fixtures.js';
import {
  createSessionFixture,
  createTextbook,
  loginTeacher,
  publishedBlock,
  strokeOps,
  studentClient,
} from '../helpers/content.js';
import { openSock } from '../helpers/ws.js';
import { assignBlockVersion } from '../../src/db/assign.js';

type LeaseEvt = Extract<RealtimeServerEvent, { type: 'ink.lease_changed' }>;
type OpsEvt = Extract<RealtimeServerEvent, { type: 'ink.operations' }>;

describe('M4-3 교사 첨삭 레이어·작성 lease·PC 선택 공유 (INK-02/06, 03 §8)', () => {
  const admin = migratorClient();
  const A = '0a000000-0000-4000-8000-00000000a803';
  const B = '0b000000-0000-4000-8000-00000000b803';
  let app: FastifyInstance;
  let fa: AcademyFixture;
  let ta: Client; // 강사 세션 1 (PC)
  let ta2: Client; // 같은 강사의 세션 2 (태블릿)
  let director: Client;
  let tb: Client; // 타 학원 강사
  let s0: Client; // 학생 0의 태블릿 A
  let url: string;
  let sessionId: string;
  let docId: string;
  let studentLayerId: string;
  let teacherLayerId: string;
  let deviceA: string;

  beforeAll(async () => {
    await purgeAcademies(admin, [A, B]);
    fa = await createAcademyFixture(admin, { academyId: A, name: '학원A', slug: 'a-an' });
    const fb = await createAcademyFixture(admin, { academyId: B, name: '학원B', slug: 'b-an' });
    app = await testApp();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    url = `ws://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/api/v1/realtime`;
    ta = new Client(app);
    ta2 = new Client(app);
    director = new Client(app);
    tb = new Client(app);
    await loginTeacher(ta, fa);
    await loginTeacher(ta2, fa);
    await loginTeacher(director, { teacher: fa.director });
    await loginTeacher(tb, fb);
    const t = await createTextbook(ta);
    const bv = (await publishedBlock(ta, t.versionId, '첨삭 문제')).id;
    const sf = await createSessionFixture(admin, {
      academyId: A,
      teacherMembershipId: fa.teacher.membershipId,
      studentIds: fa.students.map((s) => s.id),
    });
    sessionId = sf.sessionId;
    await assignBlockVersion(admin, {
      academyId: A,
      sessionId,
      studentId: fa.students[0]!.id,
      blockVersionId: bv,
    });
    s0 = await studentClient(app, admin, fa, 0);
    const dev = await admin.query<{ device_id: string }>(
      `SELECT device_id FROM device_assignments WHERE student_id = $1 AND released_at IS NULL`,
      [fa.students[0]!.id],
    );
    deviceA = dev.rows[0]!.device_id;
    const act = (await s0.call('GET', '/api/v1/me/current-activity')).json();
    docId = act.activity.unit.attempt.inkDocumentId;
    studentLayerId = act.activity.unit.attempt.layerId;
  });
  afterAll(async () => {
    await app.close();
    await purgeAcademies(admin, [A, B]);
    await admin.end();
  });

  it('교사 첨삭 레이어: 교사 1명당 하나(201→200), 학생·타 학원은 만들 수 없다', async () => {
    const r1 = await ta.call('POST', `/api/v1/ink/${docId}/layers`, { kind: 'TEACHER' });
    expect(r1.statusCode, r1.body).toBe(201);
    expect(r1.json().layer).toMatchObject({ kind: 'TEACHER', ownerName: '학원A 강사' });
    teacherLayerId = r1.json().layer.id;
    const r2 = await ta2.call('POST', `/api/v1/ink/${docId}/layers`, { kind: 'TEACHER' });
    expect(r2.statusCode).toBe(200);
    expect(r2.json().layer.id).toBe(teacherLayerId); // 같은 교사의 다른 세션도 같은 레이어
    expect(
      (await s0.call('POST', `/api/v1/ink/${docId}/layers`, { kind: 'TEACHER' })).statusCode,
    ).toBe(401);
    expect(
      (await tb.call('POST', `/api/v1/ink/${docId}/layers`, { kind: 'TEACHER' })).statusCode,
    ).toBe(404);
    // 원장은 자기 레이어를 따로 가진다
    const r3 = await director.call('POST', `/api/v1/ink/${docId}/layers`, { kind: 'TEACHER' });
    expect(r3.statusCode).toBe(201);
    expect(r3.json().layer.id).not.toBe(teacherLayerId);
    // 교사 snapshot은 자기 첨삭 레이어를 writableLayerId로 준다
    const snap = (await ta.call('GET', `/api/v1/ink/${docId}/snapshot`)).json();
    expect(snap.writableLayerId).toBe(teacherLayerId);
    expect(snap.layers.map((l: { kind: string }) => l.kind).sort()).toEqual([
      'STUDENT',
      'TEACHER',
      'TEACHER',
    ]);
  });

  it('첨삭 획이 학생 문서에 별도 레이어로 저장되고 학생 구독자에게 방송된다. 학생은 교사 레이어에 쓰거나 교사 획을 지울 수 없다 (INK-02)', async () => {
    const st = await openSock(url, s0.cookieHeader());
    await st.waitType('hello');
    await st.request({ type: 'subscribe', channel: `ink:${docId}` });
    // 학생이 먼저 한 획
    const mine = strokeOps(1);
    const w0 = await s0.call('POST', `/api/v1/ink/${docId}/operations`, {
      layerId: studentLayerId,
      clientId: randomUUID(),
      operations: mine,
    });
    expect(w0.statusCode, w0.body).toBe(200);
    expect(w0.json().leaseId).toBeTruthy();
    // 교사 첨삭
    const ann = strokeOps(1);
    const w1 = await ta.call('POST', `/api/v1/ink/${docId}/operations`, {
      layerId: teacherLayerId,
      clientId: randomUUID(),
      operations: ann,
    });
    expect(w1.statusCode, w1.body).toBe(200);
    const got = (await st.wait(
      (e) => e.type === 'ink.operations' && e.layerId === teacherLayerId,
    )) as OpsEvt;
    expect(got.operations[0]).toMatchObject({
      operationId: ann[0]!.operationId,
      layerId: teacherLayerId,
    });
    // 학생 snapshot: 두 레이어의 op가 모두 보이고, 교사 레이어의 작성자 이름이 있다
    const snap = (await s0.call('GET', `/api/v1/ink/${docId}/snapshot`)).json();
    expect(snap.writableLayerId).toBe(studentLayerId);
    expect(snap.operations.map((o: { layerId: string }) => o.layerId)).toEqual([
      studentLayerId,
      teacherLayerId,
    ]);
    expect(snap.layers.find((l: { id: string }) => l.id === teacherLayerId).ownerName).toBe(
      '학원A 강사',
    );
    // 학생이 교사 레이어에 쓰기 → 403
    const bad1 = await s0.call('POST', `/api/v1/ink/${docId}/operations`, {
      layerId: teacherLayerId,
      clientId: randomUUID(),
      operations: strokeOps(1, 5),
    });
    expect(bad1.statusCode).toBe(403);
    // 학생이 자기 레이어로 교사 획 DELETE → 403, 교사 획은 남는다
    const bad2 = await s0.call('POST', `/api/v1/ink/${docId}/operations`, {
      layerId: studentLayerId,
      clientId: randomUUID(),
      operations: [
        {
          type: 'STROKE_DELETE',
          operationId: randomUUID(),
          clientSeq: 9,
          strokeId: ann[0]!.strokeId,
          payload: {},
        },
      ],
    });
    expect(bad2.statusCode, bad2.body).toBe(403);
    // 교사가 학생 레이어에 쓰기 → 403, 원장이 강사의 첨삭 레이어에 쓰기 → 403
    expect(
      (
        await ta.call('POST', `/api/v1/ink/${docId}/operations`, {
          layerId: studentLayerId,
          clientId: randomUUID(),
          operations: strokeOps(1, 7),
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await director.call('POST', `/api/v1/ink/${docId}/operations`, {
          layerId: teacherLayerId,
          clientId: randomUUID(),
          operations: strokeOps(1, 7),
        })
      ).statusCode,
    ).toBe(403);
    const after = (await ta.call('GET', `/api/v1/ink/${docId}/snapshot`)).json();
    expect(after.operations).toHaveLength(2);
    st.close();
  });

  it('INK-06: 같은 교사의 두 세션이 같은 첨삭 레이어를 쓰면 두 번째는 409. 명시적 인계 뒤에만 쓸 수 있고 이전 세션은 lease_changed로 안다', async () => {
    const pc = await openSock(url, ta.cookieHeader());
    await pc.waitType('hello');
    await pc.request({ type: 'subscribe', channel: `ink:${docId}` });
    // 세션 1(PC)이 방금 썼으므로 lease 보유. 세션 2(태블릿)의 쓰기는 409
    const blocked = await ta2.call('POST', `/api/v1/ink/${docId}/operations`, {
      layerId: teacherLayerId,
      clientId: randomUUID(),
      operations: strokeOps(1, 20),
    });
    expect(blocked.statusCode, blocked.body).toBe(409);
    expect(blocked.json()).toMatchObject({
      code: 'WRITE_LEASE_REQUIRED',
      details: { layerId: teacherLayerId, holderLabel: '학원A 강사' },
    });
    const snap2 = (await ta2.call('GET', `/api/v1/ink/${docId}/snapshot`)).json();
    expect(snap2.lease).toMatchObject({ layerId: teacherLayerId, heldByMe: false });
    const snap1 = (await ta.call('GET', `/api/v1/ink/${docId}/snapshot`)).json();
    expect(snap1.lease).toMatchObject({ layerId: teacherLayerId, heldByMe: true });
    const firstLeaseId = snap1.lease.leaseId;
    // 인계 없는 lease 요청도 409
    expect(
      (await ta2.call('POST', `/api/v1/ink/${docId}/lease`, { layerId: teacherLayerId }))
        .statusCode,
    ).toBe(409);
    // 명시적 인계
    const take = await ta2.call('POST', `/api/v1/ink/${docId}/lease`, {
      layerId: teacherLayerId,
      takeover: true,
    });
    expect(take.statusCode, take.body).toBe(200);
    expect(take.json()).toMatchObject({ tookOver: true, previousHolderLabel: '학원A 강사' });
    expect(take.json().lease.heldByMe).toBe(true);
    expect(take.json().lease.leaseId).not.toBe(firstLeaseId); // 보유자가 바뀌면 lease ID가 바뀐다
    const evt = (await pc.waitType('ink.lease_changed')) as LeaseEvt;
    expect(evt).toMatchObject({
      documentId: docId,
      layerId: teacherLayerId,
      leaseId: take.json().lease.leaseId,
    });
    // 이제 세션 2는 쓰고, 세션 1은 409 (조용한 덮어쓰기 없음)
    const ok2 = await ta2.call('POST', `/api/v1/ink/${docId}/operations`, {
      layerId: teacherLayerId,
      clientId: randomUUID(),
      operations: strokeOps(1, 21),
    });
    expect(ok2.statusCode, ok2.body).toBe(200);
    expect(ok2.json().leaseId).toBe(take.json().lease.leaseId);
    const lost = await ta.call('POST', `/api/v1/ink/${docId}/operations`, {
      layerId: teacherLayerId,
      clientId: randomUUID(),
      operations: strokeOps(1, 30),
    });
    expect(lost.statusCode).toBe(409);
    // 다른 세션의 lease는 놓을 수 없고, 자기 것은 놓을 수 있다. 놓은 뒤에는 세션 1이 바로 쓴다
    expect(
      (
        await ta.call('POST', `/api/v1/ink/${docId}/lease/release`, { layerId: teacherLayerId })
      ).json(),
    ).toEqual({ released: false });
    expect(
      (
        await ta2.call('POST', `/api/v1/ink/${docId}/lease/release`, { layerId: teacherLayerId })
      ).json(),
    ).toEqual({ released: true });
    const back = await ta.call('POST', `/api/v1/ink/${docId}/operations`, {
      layerId: teacherLayerId,
      clientId: randomUUID(),
      operations: strokeOps(1, 31),
    });
    expect(back.statusCode, back.body).toBe(200);
    await pc.waitType('ink.lease_changed'); // 세션 1이 새 보유자
    // 학생 레이어의 lease와는 무관: 학생은 계속 쓴다
    const stu = await s0.call('POST', `/api/v1/ink/${docId}/operations`, {
      layerId: studentLayerId,
      clientId: randomUUID(),
      operations: strokeOps(1, 40),
    });
    expect(stu.statusCode, stu.body).toBe(200);
    // 쓰기 권한이 없는 레이어의 lease는 요청할 수 없다
    expect(
      (
        await s0.call('POST', `/api/v1/ink/${docId}/lease`, {
          layerId: teacherLayerId,
          takeover: true,
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await tb.call('POST', `/api/v1/ink/${docId}/lease`, {
          layerId: teacherLayerId,
          takeover: true,
        })
      ).statusCode,
    ).toBe(404);
    pc.close();
  });

  it('INK-06 학생: 태블릿 A가 쓰던 레이어를 강사가 아웃하면 lease가 풀려 새 태블릿 B가 바로 쓴다. 아웃 없이 바뀐 기기는 인계가 필요하다', async () => {
    // 태블릿 A가 lease 보유 중 → 강사 아웃 → lease 삭제
    const rel = await ta.call('POST', `/api/v1/devices/${deviceA}/release`, undefined, {
      'idempotency-key': randomUUID(),
    });
    expect(rel.statusCode, rel.body).toBe(200);
    const leases = await admin.query(`SELECT 1 FROM document_write_leases WHERE device_id = $1`, [
      deviceA,
    ]);
    expect(leases.rowCount).toBe(0);
    // 새 태블릿 B에 같은 학생 → 바로 쓴다
    const sB = await studentClient(app, admin, fa, 0);
    const okB = await sB.call('POST', `/api/v1/ink/${docId}/operations`, {
      layerId: studentLayerId,
      clientId: randomUUID(),
      operations: strokeOps(1, 50),
    });
    expect(okB.statusCode, okB.body).toBe(200);
    // 아웃 절차 없이(DB 직접) 태블릿 C로 바꾸면 B의 lease가 남아 있어 C는 409 → 인계 뒤 쓴다
    const sC = await studentClient(app, admin, fa, 0);
    const blocked = await sC.call('POST', `/api/v1/ink/${docId}/operations`, {
      layerId: studentLayerId,
      clientId: randomUUID(),
      operations: strokeOps(1, 60),
    });
    expect(blocked.statusCode, blocked.body).toBe(409);
    expect(blocked.json().code).toBe('WRITE_LEASE_REQUIRED');
    const take = await sC.call('POST', `/api/v1/ink/${docId}/lease`, {
      layerId: studentLayerId,
      takeover: true,
    });
    expect(take.statusCode, take.body).toBe(200);
    expect(take.json().tookOver).toBe(true);
    const okC = await sC.call('POST', `/api/v1/ink/${docId}/operations`, {
      layerId: studentLayerId,
      clientId: randomUUID(),
      operations: strokeOps(1, 60),
    });
    expect(okC.statusCode, okC.body).toBe(200);
    s0 = sC;
  });

  it('PC 선택 공유 (03 §8): PUT focus → live.focus, 수업 채널 session.focus_changed. 타 학원·학생은 거부', async () => {
    const tab = await openSock(url, ta2.cookieHeader());
    await tab.waitType('hello');
    await tab.request({ type: 'subscribe', channel: `session:${sessionId}` });
    const r = await ta.call('PUT', `/api/v1/sessions/${sessionId}/focus`, {
      studentId: fa.students[0]!.id,
    });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().studentId).toBe(fa.students[0]!.id);
    const evt = await tab.waitType('session.focus_changed');
    expect(evt).toMatchObject({
      sessionId,
      membershipId: fa.teacher.membershipId,
      studentId: fa.students[0]!.id,
    });
    const live = (await ta2.call('GET', `/api/v1/sessions/${sessionId}/live`)).json();
    expect(live.focus).toMatchObject({ studentId: fa.students[0]!.id });
    // 원장의 선택은 별도
    const liveD = (await director.call('GET', `/api/v1/sessions/${sessionId}/live`)).json();
    expect(liveD.focus).toBeNull();
    expect(
      (await ta.call('PUT', `/api/v1/sessions/${sessionId}/focus`, { studentId: randomUUID() }))
        .statusCode,
    ).toBe(404);
    expect(
      (await tb.call('PUT', `/api/v1/sessions/${sessionId}/focus`, { studentId: null })).statusCode,
    ).toBe(404);
    expect(
      (await s0.call('PUT', `/api/v1/sessions/${sessionId}/focus`, { studentId: null })).statusCode,
    ).toBe(401);
    const clear = await ta.call('PUT', `/api/v1/sessions/${sessionId}/focus`, { studentId: null });
    expect(clear.json().studentId).toBeNull();
    tab.close();
  });
});
