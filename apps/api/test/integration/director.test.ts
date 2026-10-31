import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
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
import { assignBlockVersion } from '../../src/db/assign.js';

const idem = () => ({ 'idempotency-key': randomUUID() });

/**
 * M6 원장 관제·종료 보고 (01 R07, 03 §9, REPORT-01): 원장만 관제, 학생별 활동·대기·경보, 지원 요청과 강사 확인 응답,
 * 수업 기록(완료·오답·판정·미해결·지도·대체학습·제안 시작점), 요약 저장·확정·revision, 종료가 미해결을 해결로 바꾸지 않음.
 */
describe('원장 관제·지원 요청·수업 기록·요약', () => {
  const admin = migratorClient();
  const A = '0a000000-0000-4000-8000-00000000aa06';
  const B = '0b000000-0000-4000-8000-00000000bb06';
  let app: FastifyInstance;
  let fa: AcademyFixture;
  let ta: Client;
  let da: Client;
  let db: Client;
  let s0: Client;
  let sessionId: string;
  let unit0: string;
  let doc0: string;
  let layer0: string;
  let requestId: string;
  let supportId: string;

  beforeAll(async () => {
    await purgeAcademies(admin, [A, B]);
    fa = await createAcademyFixture(admin, {
      academyId: A,
      name: '학원A',
      slug: 'a-dir',
      studentCount: 2,
    });
    const fb = await createAcademyFixture(admin, { academyId: B, name: '학원B', slug: 'b-dir' });
    app = await testApp();
    ta = new Client(app);
    da = new Client(app);
    db = new Client(app);
    await loginTeacher(ta, fa);
    await loginTeacher(da, { teacher: fa.director });
    await loginTeacher(db, { teacher: fb.director });
    const t = await createTextbook(ta);
    const p1 = (await publishedBlock(ta, t.versionId, '기록 문제 1')).id;
    const p2 = (await publishedBlock(ta, t.versionId, '기록 문제 2')).id;
    const sf = await createSessionFixture(admin, {
      academyId: A,
      teacherMembershipId: fa.teacher.membershipId,
      studentIds: fa.students.map((s) => s.id),
    });
    sessionId = sf.sessionId;
    await admin.query(`UPDATE lesson_sessions SET status = 'LIVE' WHERE id = $1`, [sessionId]);
    const a0 = await assignBlockVersion(admin, {
      academyId: A,
      sessionId,
      studentId: fa.students[0]!.id,
      blockVersionId: p1,
      policy: { teacherCheck: 'ALWAYS' },
    });
    unit0 = a0.unitExecutionIds[0]!;
    await assignBlockVersion(admin, {
      academyId: A,
      sessionId,
      studentId: fa.students[0]!.id,
      blockVersionId: p2,
    });
    await admin.query(`UPDATE student_plans SET required_goal = '문제 1~2 완료' WHERE id = $1`, [
      a0.planId,
    ]);
    // 학생 2는 계획만 있고(초안) 기기가 없다 — 운영에서는 학생 추가 시 빈 계획이 생긴다
    await admin.query(
      `INSERT INTO student_plans (academy_id, session_student_id) SELECT academy_id, id FROM session_students WHERE session_id = $1 AND student_id = $2`,
      [sessionId, fa.students[1]!.id],
    );
    s0 = await studentClient(app, admin, fa, 0);
    const act = (await s0.call('GET', '/api/v1/me/current-activity')).json();
    doc0 = act.activity.unit.attempt.inkDocumentId;
    layer0 = act.activity.unit.attempt.layerId;
  });
  afterAll(async () => {
    await app.close();
    await purgeAcademies(admin, [A, B]);
    await admin.end();
  });

  it('원장만 관제를 본다. 진행 수업·학생별 활동·필수 목표·연결 상태·읽기 전용 풀이 포인터', async () => {
    expect((await ta.call('GET', '/api/v1/director/live')).statusCode).toBe(403);
    expect((await s0.call('GET', '/api/v1/director/live')).statusCode).toBe(401);
    const r = await da.call('GET', '/api/v1/director/live');
    expect(r.statusCode, r.body).toBe(200);
    const sess = r.json().sessions.find((x: { id: string }) => x.id === sessionId);
    expect(sess).toMatchObject({
      status: 'LIVE',
      teacherName: '학원A 강사',
      className: '테스트반',
    });
    const me = sess.students.find((x: { studentId: string }) => x.studentId === fa.students[0]!.id);
    expect(me).toMatchObject({
      requiredGoal: '문제 1~2 완료',
      connection: 'ONLINE',
      progress: { total: 2, completed: 0 },
      helpWaiting: null,
      fallback: null,
    });
    expect(me.activity).toMatchObject({
      blockTitle: '기록 문제 1',
      unitStatus: 'READY',
      isFallback: false,
    });
    expect(me.activity.attempt.inkDocumentId).toBe(doc0);
    expect(JSON.stringify(me)).not.toContain('answer'); // 정답 ID·문서는 포함하지 않는다
    const other = sess.students.find(
      (x: { studentId: string }) => x.studentId === fa.students[1]!.id,
    );
    expect(other.connection).toBe('NO_DEVICE');
    expect(other.planStatus).toBe('DRAFT');
    // 타 학원 원장에게는 이 수업이 보이지 않는다
    expect(
      (await db.call('GET', '/api/v1/director/live'))
        .json()
        .sessions.map((x: { id: string }) => x.id),
    ).not.toContain(sessionId);
  });

  it('경보: 질문 10분 이상·약속 초과·종료 전 확인 남음 (기준은 조정 가능한 초기값)', async () => {
    const w = await s0.call('POST', `/api/v1/ink/${doc0}/operations`, {
      layerId: layer0,
      clientId: randomUUID(),
      operations: strokeOps(1),
    });
    expect(w.statusCode).toBe(200);
    const req = await s0.call('POST', '/api/v1/help-requests', {}, idem());
    expect(req.statusCode, req.body).toBe(201);
    requestId = req.json().id;
    let me = (await da.call('GET', '/api/v1/director/live'))
      .json()
      .sessions.find((x: { id: string }) => x.id === sessionId)
      .students.find((x: { studentId: string }) => x.studentId === fa.students[0]!.id);
    expect(me.helpWaiting).toMatchObject({ id: requestId, kind: 'HELP', status: 'OPEN' });
    expect(me.alerts.map((a: { code: string }) => a.code)).not.toContain('HELP_WAIT_LONG');
    // 11분 전 요청으로 바꾸고 2분 전 약속을 지난 상태로
    await admin.query(
      `UPDATE help_requests SET requested_at = now() - interval '11 minutes', promised_at = now() - interval '2 minutes', acknowledged_at = now() - interval '5 minutes', status = 'ACKNOWLEDGED' WHERE id = $1`,
      [requestId],
    );
    // 수업 종료 10분 전
    await admin.query(
      `UPDATE lesson_sessions SET starts_at = now() - interval '110 minutes' WHERE id = $1`,
      [sessionId],
    );
    // 다른 단위가 확인 대기 (강사 확인 정책)
    const u = (await s0.call('GET', `/api/v1/units/${unit0}`)).json().unit;
    const done = await s0.call(
      'POST',
      `/api/v1/units/${unit0}/complete`,
      { expectedRevision: u.revision, inkLatestSeq: 1 },
      idem(),
    );
    expect(done.statusCode, done.body).toBe(200);
    const chk = await s0.call(
      'POST',
      `/api/v1/units/${unit0}/self-check`,
      { expectedRevision: done.json().unit.revision, result: 'CORRECT' },
      idem(),
    );
    expect(chk.json().unit.status).toBe('AWAITING_REVIEW');
    const live = (await da.call('GET', '/api/v1/director/live')).json();
    const sess = live.sessions.find((x: { id: string }) => x.id === sessionId);
    expect(sess.minutesLeft).toBeLessThanOrEqual(10);
    me = sess.students.find((x: { studentId: string }) => x.studentId === fa.students[0]!.id);
    const codes = me.alerts.map((a: { code: string }) => a.code);
    expect(codes).toEqual(
      expect.arrayContaining(['HELP_WAIT_LONG', 'PROMISE_OVERDUE', 'REVIEW_BEFORE_END']),
    );
    expect(me.helpWaiting.waitingSeconds).toBeGreaterThanOrEqual(11 * 60 - 5);
    expect(me.awaitingReviewCount).toBe(1);
    expect(sess.alertCount).toBeGreaterThanOrEqual(3);
    expect(live.thresholds).toMatchObject({
      helpWaitSec: 600,
      fallbackLongSec: 900,
      endSoonSec: 900,
    });
  });

  it('지원 요청: 원장이 표시 → 강사 라이브·관제에 보임 → 강사가 확인 응답. 타 학원·학생은 거부', async () => {
    expect(
      (
        await ta.call(
          'POST',
          '/api/v1/support-requests',
          { sessionId, studentId: fa.students[0]!.id },
          idem(),
        )
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await db.call(
          'POST',
          '/api/v1/support-requests',
          { sessionId, studentId: fa.students[0]!.id },
          idem(),
        )
      ).statusCode,
    ).toBe(404);
    const r = await da.call(
      'POST',
      '/api/v1/support-requests',
      { sessionId, studentId: fa.students[0]!.id, note: '질문 11분째예요' },
      idem(),
    );
    expect(r.statusCode, r.body).toBe(201);
    supportId = r.json().id;
    expect(r.json()).toMatchObject({
      studentName: '학원A 학생1',
      createdByName: '학원A 원장',
      acknowledgedAt: null,
      note: '질문 11분째예요',
    });
    const live = (await ta.call('GET', `/api/v1/sessions/${sessionId}/live`)).json();
    expect(live.support.map((x: { id: string }) => x.id)).toEqual([supportId]);
    const dir = (await da.call('GET', '/api/v1/director/live'))
      .json()
      .sessions.find((x: { id: string }) => x.id === sessionId);
    expect(dir.support[0].id).toBe(supportId);
    expect(
      (await db.call('POST', `/api/v1/support-requests/${supportId}/acknowledge`, {}, idem()))
        .statusCode,
    ).toBe(404);
    const ack = await ta.call(
      'POST',
      `/api/v1/support-requests/${supportId}/acknowledge`,
      { response: '지금 갑니다' },
      idem(),
    );
    expect(ack.statusCode, ack.body).toBe(200);
    expect(ack.json()).toMatchObject({ acknowledgedByName: '학원A 강사', response: '지금 갑니다' });
    // 다시 확인해도 그대로 (멱등)
    const again = await ta.call(
      'POST',
      `/api/v1/support-requests/${supportId}/acknowledge`,
      { response: '다른 말' },
      idem(),
    );
    expect(again.json().response).toBe('지금 갑니다');
    const list = await ta.call('GET', `/api/v1/sessions/${sessionId}/support-requests`);
    expect(list.json().requests).toHaveLength(1);
  });

  it('수업 기록: 완료·오답·판정·미해결 요청·제안 시작점. 요약 저장·revision·확정. 종료가 미해결을 해결로 바꾸지 않는다 (REPORT-01)', async () => {
    // 강사 판정 RETRY → 다시 풀고 틀렸어요 → 오답 1
    let u = (await ta.call('GET', `/api/v1/units/${unit0}`)).json().unit;
    const rv = await ta.call(
      'POST',
      `/api/v1/units/${unit0}/review`,
      { expectedRevision: u.revision, result: 'RETRY' },
      idem(),
    );
    expect(rv.statusCode, rv.body).toBe(200);
    expect(rv.json().unit.status).toBe('REVISING');
    const act = (await s0.call('GET', '/api/v1/me/current-activity')).json();
    const doc = act.activity.unit.attempt.inkDocumentId;
    const w = await s0.call('POST', `/api/v1/ink/${doc}/operations`, {
      layerId: act.activity.unit.attempt.layerId,
      clientId: randomUUID(),
      operations: strokeOps(1, 50),
    });
    expect(w.statusCode, w.body).toBe(200);
    const seq = (await s0.call('GET', `/api/v1/ink/${doc}/snapshot`)).json().latestSeq;
    u = (await s0.call('GET', `/api/v1/units/${unit0}`)).json().unit;
    const done = await s0.call(
      'POST',
      `/api/v1/units/${unit0}/complete`,
      { expectedRevision: u.revision, inkLatestSeq: seq },
      idem(),
    );
    expect(done.statusCode, done.body).toBe(200);
    const chk = await s0.call(
      'POST',
      `/api/v1/units/${unit0}/self-check`,
      { expectedRevision: done.json().unit.revision, result: 'INCORRECT' },
      idem(),
    );
    expect(chk.statusCode, chk.body).toBe(200);
    // 확인 대기로 다시 들어가며 서버가 REVIEW 요청을 올렸다(판정으로 이전 질문은 해결됨). ✋는 그 요청을 돌려준다
    const req2 = await s0.call('POST', '/api/v1/help-requests', {}, idem());
    expect([200, 201]).toContain(req2.statusCode);
    expect(req2.json().kind).toBe('REVIEW');

    const rep = await ta.call('GET', `/api/v1/sessions/${sessionId}/report`);
    expect(rep.statusCode, rep.body).toBe(200);
    const me = rep
      .json()
      .students.find((x: { studentId: string }) => x.studentId === fa.students[0]!.id);
    expect(me.totals).toMatchObject({
      blocks: 2,
      blocksCompleted: 0,
      units: 2,
      unitsCompleted: 0,
      wrongCount: 1,
      retry: 1,
    });
    expect(me.blocks[0].units[0]).toMatchObject({
      label: '문제',
      attempts: 2,
      status: 'AWAITING_REVIEW',
      selfResult: 'INCORRECT',
      wrongCount: 1,
      teacherResult: 'RETRY',
    });
    expect(me.unresolvedHelp.map((h: { id: string }) => h.id)).toEqual([req2.json().id]);
    expect(me.suggestedNextStart).toBe('기록 문제 1 · 문제');
    expect(me.summary).toBeNull();
    expect(rep.json().support).toHaveLength(1);
    // 원장도 기록을 본다, 타 학원은 404, 학생은 401
    expect((await da.call('GET', `/api/v1/sessions/${sessionId}/report`)).statusCode).toBe(200);
    expect((await db.call('GET', `/api/v1/sessions/${sessionId}/report`)).statusCode).toBe(404);
    expect((await s0.call('GET', `/api/v1/sessions/${sessionId}/report`)).statusCode).toBe(401);

    // 요약 저장 → revision → 확정
    const bad = await ta.call(
      'PUT',
      `/api/v1/sessions/${sessionId}/students/${fa.students[0]!.id}/summary`,
      { expectedRevision: 3, rpmHomework: 'x' },
    );
    expect(bad.statusCode).toBe(409);
    const save = await ta.call(
      'PUT',
      `/api/v1/sessions/${sessionId}/students/${fa.students[0]!.id}/summary`,
      {
        expectedRevision: 0,
        completedRange: '기록 문제 1 (다시 풀기 중)',
        unresolvedNotes: '질문 1건 남음',
        rpmHomework: 'RPM 3-2 홀수',
        nextStart: '기록 문제 1 · 문제',
      },
    );
    expect(save.statusCode, save.body).toBe(200);
    expect(save.json().summary).toMatchObject({
      revision: 1,
      rpmHomework: 'RPM 3-2 홀수',
      finalizedAt: null,
    });
    expect(
      (
        await db.call(
          'PUT',
          `/api/v1/sessions/${sessionId}/students/${fa.students[0]!.id}/summary`,
          { expectedRevision: 1 },
        )
      ).statusCode,
    ).toBe(404);

    // 수업 종료: 미해결 요청은 그대로(OPEN), 단위 상태도 그대로, 요약 확정
    const end = await ta.call('POST', `/api/v1/sessions/${sessionId}/end`);
    expect(end.statusCode, end.body).toBe(200);
    const after = (await ta.call('GET', `/api/v1/sessions/${sessionId}/report`)).json();
    const me2 = after.students.find(
      (x: { studentId: string }) => x.studentId === fa.students[0]!.id,
    );
    expect(me2.unresolvedHelp).toHaveLength(1);
    expect(me2.blocks[0].units[0].status).toBe('AWAITING_REVIEW'); // 종료가 상태를 바꾸지 않는다
    const fin = await ta.call(
      'PUT',
      `/api/v1/sessions/${sessionId}/students/${fa.students[0]!.id}/summary`,
      {
        expectedRevision: 1,
        completedRange: '기록 문제 1 (다시 풀기 중)',
        unresolvedNotes: '질문 1건 이월',
        rpmHomework: 'RPM 3-2 홀수',
        nextStart: '기록 문제 1 · 문제 (이월)',
        finalize: true,
      },
    );
    expect(fin.statusCode, fin.body).toBe(200);
    expect(fin.json().summary).toMatchObject({
      revision: 2,
      finalizedByName: '학원A 강사',
      nextStart: '기록 문제 1 · 문제 (이월)',
    });
    expect(fin.json().summary.finalizedAt).not.toBeNull();
    // 끝난 수업은 관제 목록에서 빠진다
    expect(
      (await da.call('GET', '/api/v1/director/live'))
        .json()
        .sessions.map((x: { id: string }) => x.id),
    ).not.toContain(sessionId);
  });
});
