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

/**
 * M4-2 도움 요청·지도 (02 §6·§8, HELP-01/02): 한 번 누르기·자동 맥락·중복 방지·취소, 읽음·약속·지도 시작/종료·해결,
 * 확인 대기 자동 REVIEW 요청과 판정 시 해결, 강사당 열린 지도 하나, 대기 시간 측정, 권한.
 */
describe('도움 요청: 요청 → 읽음/약속 → 지도 시작/종료 → 해결, 확인 요청 자동 생성', () => {
  const admin = migratorClient();
  const A = '0a000000-0000-4000-8000-00000000a901';
  const B = '0b000000-0000-4000-8000-00000000b901';
  let app: FastifyInstance;
  let fa: AcademyFixture;
  let ta: Client;
  let tb: Client;
  let s0: Client;
  let s1: Client;
  let sessionId: string;
  let unit0: string;
  let unit1: string;
  let firstRequestId: string;

  beforeAll(async () => {
    await purgeAcademies(admin, [A, B]);
    fa = await createAcademyFixture(admin, {
      academyId: A,
      name: '학원A',
      slug: 'a-help',
      studentCount: 2,
    });
    const fb = await createAcademyFixture(admin, { academyId: B, name: '학원B', slug: 'b-help' });
    app = await testApp();
    ta = new Client(app);
    tb = new Client(app);
    await loginTeacher(ta, fa);
    await loginTeacher(tb, fb);
    const t = await createTextbook(ta);
    const p1 = (await publishedBlock(ta, t.versionId, '질문 문제 1')).id;
    const p2 = (await publishedBlock(ta, t.versionId, '질문 문제 2')).id;
    const sf = await createSessionFixture(admin, {
      academyId: A,
      teacherMembershipId: fa.teacher.membershipId,
      studentIds: fa.students.map((s) => s.id),
    });
    sessionId = sf.sessionId;
    const a0 = await assignBlockVersion(admin, {
      academyId: A,
      sessionId,
      studentId: fa.students[0]!.id,
      blockVersionId: p1,
    });
    const a0b = await assignBlockVersion(admin, {
      academyId: A,
      sessionId,
      studentId: fa.students[0]!.id,
      blockVersionId: p2,
    });
    unit0 = a0.unitExecutionIds[0]!;
    unit1 = a0b.unitExecutionIds[0]!;
    await assignBlockVersion(admin, {
      academyId: A,
      sessionId,
      studentId: fa.students[1]!.id,
      blockVersionId: p1,
      policy: { teacherCheck: 'ALWAYS' },
    });
    s0 = await studentClient(app, admin, fa, 0);
    s1 = await studentClient(app, admin, fa, 1);
  });
  afterAll(async () => {
    await app.close();
    await purgeAcademies(admin, [A, B]);
    await admin.end();
  });

  it('HELP-01: 한 번 누르기로 현재 단위·시도가 자동 첨부되고, 중복 클릭은 같은 요청을 돌려준다', async () => {
    // 풀이 중 상태로 만든다 (획 1개)
    const act = (await s0.call('GET', '/api/v1/me/current-activity')).json();
    await s0.call('POST', `/api/v1/ink/${act.activity.unit.attempt.inkDocumentId}/operations`, {
      layerId: act.activity.unit.attempt.layerId,
      clientId: randomUUID(),
      operations: strokeOps(1),
    });
    const r = await s0.call(
      'POST',
      '/api/v1/help-requests',
      {},
      { 'idempotency-key': randomUUID() },
    );
    expect(r.statusCode, r.body).toBe(201);
    const req = r.json();
    firstRequestId = req.id;
    expect(req).toMatchObject({
      kind: 'HELP',
      status: 'OPEN',
      unitExecutionId: unit0,
      label: '질문 문제 1 · 문제 · 풀이 중',
      context: {
        blockTitle: '질문 문제 1',
        unitLabel: '문제',
        unitStatus: 'SOLVING',
        attemptNo: 1,
      },
      waitingSeconds: 0,
      overdueSeconds: null,
    });
    expect(req.attemptId).toBe(act.activity.unit.attempt.id);
    const again = await s0.call(
      'POST',
      '/api/v1/help-requests',
      {},
      { 'idempotency-key': randomUUID() },
    );
    expect(again.statusCode).toBe(200);
    expect(again.json().id).toBe(req.id);
    const mine = await s0.call('GET', '/api/v1/me/help-requests');
    expect(mine.json().active.map((x: { id: string }) => x.id)).toEqual([req.id]);
    expect(mine.json().intervention).toBeNull();
    // 강사 목록
    const list = await ta.call('GET', `/api/v1/sessions/${sessionId}/help-requests`);
    expect(list.statusCode).toBe(200);
    expect(list.json().requests.map((x: { id: string }) => x.id)).toEqual([req.id]);
    expect((await tb.call('GET', `/api/v1/sessions/${sessionId}/help-requests`)).statusCode).toBe(
      404,
    );
    expect(
      (await tb.call('POST', `/api/v1/help-requests/${req.id}/acknowledge`, {})).statusCode,
    ).toBe(404);
    expect(
      (
        await s1.call('POST', `/api/v1/help-requests/${req.id}/cancel`, undefined, {
          'idempotency-key': randomUUID(),
        })
      ).statusCode,
    ).toBe(404);
  });

  it('취소는 읽음 전후만 가능하고, 취소 뒤 다시 누르면 새 요청이 생긴다', async () => {
    const cancel = await s0.call(
      'POST',
      `/api/v1/help-requests/${firstRequestId}/cancel`,
      undefined,
      { 'idempotency-key': randomUUID() },
    );
    expect(cancel.statusCode, cancel.body).toBe(200);
    expect(cancel.json().status).toBe('CANCELED');
    expect(cancel.json().waitingSeconds).toBeGreaterThanOrEqual(0);
    const r = await s0.call(
      'POST',
      '/api/v1/help-requests',
      {},
      { 'idempotency-key': randomUUID() },
    );
    expect(r.statusCode).toBe(201);
    expect(r.json().id).not.toBe(firstRequestId);
    firstRequestId = r.json().id;
  });

  it('읽음·재방문 약속은 대기 종료가 아니고, 지도 시작이 대기를 끝낸다. 강사당 열린 지도는 하나', async () => {
    const ack = await ta.call(
      'POST',
      `/api/v1/help-requests/${firstRequestId}/acknowledge`,
      { promiseInMinutes: 5 },
      { 'idempotency-key': randomUUID() },
    );
    expect(ack.statusCode, ack.body).toBe(200);
    expect(ack.json().status).toBe('ACKNOWLEDGED');
    expect(ack.json().acknowledgedAt).toBeTruthy();
    expect(ack.json().promisedAt).toBeTruthy();
    expect(ack.json().serviceStartedAt).toBeNull();
    // 약속을 지나게 만들면 초과로 표시
    await admin.query(
      `UPDATE help_requests SET promised_at = now() - interval '2 minutes', requested_at = now() - interval '7 minutes' WHERE id = $1`,
      [firstRequestId],
    );
    const over = (await ta.call('GET', `/api/v1/sessions/${sessionId}/help-requests`)).json()
      .requests[0];
    expect(over.overdueSeconds).toBeGreaterThanOrEqual(119);
    expect(over.waitingSeconds).toBeGreaterThanOrEqual(419);

    // 다른 학생을 먼저 지도 중이었다면 SWITCHED로 끝난다
    const other = await ta.call(
      'POST',
      '/api/v1/interventions/start',
      { studentId: fa.students[1]!.id },
      { 'idempotency-key': randomUUID() },
    );
    expect(other.statusCode, other.body).toBe(201);
    expect(other.json().helpRequestId).toBeNull();
    const start = await ta.call(
      'POST',
      '/api/v1/interventions/start',
      { studentId: fa.students[0]!.id, helpRequestId: firstRequestId },
      { 'idempotency-key': randomUUID() },
    );
    expect(start.statusCode, start.body).toBe(201);
    expect(start.json()).toMatchObject({
      studentId: fa.students[0]!.id,
      helpRequestId: firstRequestId,
      endedAt: null,
    });
    const switched = await admin.query<{ result: string }>(
      `SELECT result FROM teaching_interventions WHERE id = $1`,
      [other.json().id],
    );
    expect(switched.rows[0]!.result).toBe('SWITCHED');
    const inService = (await ta.call('GET', `/api/v1/sessions/${sessionId}/help-requests`)).json()
      .requests[0];
    expect(inService.status).toBe('IN_SERVICE');
    expect(inService.serviceStartedAt).toBeTruthy();
    expect(inService.overdueSeconds).toBeNull();
    expect(inService.servingTeacherName).toContain('강사');
    const waitFixed = inService.waitingSeconds;
    // 지도 중에는 학생이 취소할 수 없다
    const cancel = await s0.call(
      'POST',
      `/api/v1/help-requests/${firstRequestId}/cancel`,
      undefined,
      { 'idempotency-key': randomUUID() },
    );
    expect(cancel.statusCode).toBe(409);
    const mine = (await s0.call('GET', '/api/v1/me/help-requests')).json();
    expect(mine.intervention).toMatchObject({ id: start.json().id });
    // 라이브 DTO
    const live = (await ta.call('GET', `/api/v1/sessions/${sessionId}/live`)).json();
    expect(live.myIntervention.id).toBe(start.json().id);
    const me = live.students.find((x: { studentId: string }) => x.studentId === fa.students[0]!.id);
    expect(me.intervention.id).toBe(start.json().id);
    expect(me.helpRequests[0].id).toBe(firstRequestId);
    expect(live.queue.map((q: { id: string }) => q.id)).toEqual([firstRequestId]);

    // 지도 끝 · 계속 기다림 → 요청은 ACKNOWLEDGED로, 대기 시간은 더 늘지 않는다(이미 지도 시작됨)
    const cont = await ta.call(
      'POST',
      `/api/v1/interventions/${start.json().id}/end`,
      { result: 'CONTINUE' },
      { 'idempotency-key': randomUUID() },
    );
    expect(cont.statusCode, cont.body).toBe(200);
    expect(cont.json().result).toBe('CONTINUE');
    expect(cont.json().durationSeconds).toBeGreaterThanOrEqual(0);
    const after = (await ta.call('GET', `/api/v1/sessions/${sessionId}/help-requests`)).json()
      .requests[0];
    expect(after.status).toBe('ACKNOWLEDGED');
    expect(after.waitingSeconds).toBe(waitFixed);
    // 다시 지도 시작(요청 ID 생략 → 활성 요청 자동 연결) → 해결로 종료 → 요청 RESOLVED
    const start2 = await ta.call(
      'POST',
      '/api/v1/interventions/start',
      { studentId: fa.students[0]!.id },
      { 'idempotency-key': randomUUID() },
    );
    expect(start2.json().helpRequestId).toBe(firstRequestId);
    const end = await ta.call(
      'POST',
      `/api/v1/interventions/${start2.json().id}/end`,
      { result: 'RESOLVED', note: '이항 설명' },
      { 'idempotency-key': randomUUID() },
    );
    expect(end.statusCode, end.body).toBe(200);
    const resolved = (await ta.call('GET', `/api/v1/sessions/${sessionId}/help-requests?scope=all`))
      .json()
      .requests.find((x: { id: string }) => x.id === firstRequestId);
    expect(resolved.status).toBe('RESOLVED');
    expect(resolved.resolution).toBe('이항 설명');
    expect((await s0.call('GET', '/api/v1/me/help-requests')).json().active).toEqual([]);
    const ivs = (await ta.call('GET', `/api/v1/sessions/${sessionId}/interventions`)).json()
      .interventions;
    expect(ivs).toHaveLength(3);
    expect(ivs.every((i: { endedAt: string | null }) => i.endedAt !== null)).toBe(true);
    const me2 = (await ta.call('GET', `/api/v1/sessions/${sessionId}/live`))
      .json()
      .students.find((x: { studentId: string }) => x.studentId === fa.students[0]!.id);
    expect(me2.interventionSeconds).toBeGreaterThanOrEqual(0);
    expect(me2.intervention).toBeNull();
  });

  it('HELP-02: 요청 뒤 다음 단위로 넘어가도 요청의 대상은 바뀌지 않고, 새 단위의 요청은 별도로 생긴다', async () => {
    const r1 = await s0.call(
      'POST',
      '/api/v1/help-requests',
      {},
      { 'idempotency-key': randomUUID() },
    );
    expect(r1.statusCode).toBe(201);
    expect(r1.json().unitExecutionId).toBe(unit0);
    // 단위 0 완료 → 현재 활동은 문제 2
    const unit = (await s0.call('GET', `/api/v1/units/${unit0}`)).json().unit;
    const done = await s0.call(
      'POST',
      `/api/v1/units/${unit0}/complete`,
      { expectedRevision: unit.revision, inkLatestSeq: 1 },
      { 'idempotency-key': randomUUID() },
    );
    expect(done.statusCode, done.body).toBe(200);
    await s0.call(
      'POST',
      `/api/v1/units/${unit0}/self-check`,
      { expectedRevision: done.json().unit.revision, result: 'CORRECT' },
      { 'idempotency-key': randomUUID() },
    );
    const act = (await s0.call('GET', '/api/v1/me/current-activity')).json();
    expect(act.activity.unit.executionId).toBe(unit1);
    const still = (await ta.call('GET', `/api/v1/sessions/${sessionId}/help-requests`)).json()
      .requests;
    expect(
      still.map((x: { id: string; unitExecutionId: string }) => [x.id, x.unitExecutionId]),
    ).toEqual([[r1.json().id, unit0]]);
    const r2 = await s0.call(
      'POST',
      '/api/v1/help-requests',
      {},
      { 'idempotency-key': randomUUID() },
    );
    expect(r2.statusCode).toBe(201);
    expect(r2.json().id).not.toBe(r1.json().id);
    expect(r2.json().unitExecutionId).toBe(unit1);
    expect(r2.json().context.unitStatus).toBe('READY');
    // 정리: 둘 다 해결
    for (const id of [r1.json().id, r2.json().id])
      expect(
        (
          await ta.call(
            'POST',
            `/api/v1/help-requests/${id}/resolve`,
            { resolution: '정리' },
            { 'idempotency-key': randomUUID() },
          )
        ).statusCode,
      ).toBe(200);
  });

  it('강사 확인 정책: 자가채점 뒤 확인 대기로 들어가면 REVIEW 요청이 자동 생성되고, 판정하면 해결된다', async () => {
    const act = (await s1.call('GET', '/api/v1/me/current-activity')).json();
    const u = act.activity.unit;
    const ops = await s1.call('POST', `/api/v1/ink/${u.attempt.inkDocumentId}/operations`, {
      layerId: u.attempt.layerId,
      clientId: randomUUID(),
      operations: strokeOps(1),
    });
    const fresh = (await s1.call('GET', `/api/v1/units/${u.executionId}`)).json().unit;
    const done = await s1.call(
      'POST',
      `/api/v1/units/${u.executionId}/complete`,
      { expectedRevision: fresh.revision, inkLatestSeq: ops.json().serverSeq },
      { 'idempotency-key': randomUUID() },
    );
    const check = await s1.call(
      'POST',
      `/api/v1/units/${u.executionId}/self-check`,
      { expectedRevision: done.json().unit.revision, result: 'CORRECT' },
      { 'idempotency-key': randomUUID() },
    );
    expect(check.json().unit.status).toBe('AWAITING_REVIEW');
    const mine = (await s1.call('GET', '/api/v1/me/help-requests')).json();
    expect(mine.active).toHaveLength(1);
    expect(mine.active[0]).toMatchObject({
      kind: 'REVIEW',
      status: 'OPEN',
      unitExecutionId: u.executionId,
      label: '질문 문제 1 · 문제 · 확인 대기',
    });
    // 학생이 한 번 더 눌러도 같은 요청
    const dup = await s1.call(
      'POST',
      '/api/v1/help-requests',
      {},
      { 'idempotency-key': randomUUID() },
    );
    expect(dup.statusCode).toBe(200);
    expect(dup.json().id).toBe(mine.active[0].id);
    const review = await ta.call(
      'POST',
      `/api/v1/units/${u.executionId}/review`,
      { expectedRevision: check.json().unit.revision, result: 'PASSED' },
      { 'idempotency-key': randomUUID() },
    );
    expect(review.statusCode, review.body).toBe(200);
    const after = (await ta.call('GET', `/api/v1/sessions/${sessionId}/help-requests?scope=all`))
      .json()
      .requests.find((x: { id: string }) => x.id === mine.active[0].id);
    expect(after.status).toBe('RESOLVED');
    expect(after.resolution).toBe('판정 PASSED');
    expect((await s1.call('GET', '/api/v1/me/help-requests')).json().active).toEqual([]);
    const ev = await admin.query(
      `SELECT type FROM learning_events WHERE academy_id = $1 AND student_id = $2 AND type LIKE 'help.%' ORDER BY occurred_at`,
      [A, fa.students[1]!.id],
    );
    expect(ev.rows.map((r) => r.type)).toEqual(['help.review_requested', 'help.resolved']);
  });
});
