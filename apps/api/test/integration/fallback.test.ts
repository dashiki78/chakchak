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

const idem = () => ({ 'idempotency-key': randomUUID() });

/**
 * M5 사전 대체학습 (02 §7, FALL-01~06): 후보 설정·검증, 질문 접수 시 자동 배정(원래 질문 유지), 표시 확인 → 노출,
 * 대체 중 새 질문 분리, 완료 → 다음 새 단위 → 소진 경보, 수동 배정·취소, 복귀 명령·적용·이어 풀기, 동시 배정 차단, 권한.
 */
describe('대체학습: 후보 → 자동 배정 → 노출 → 완료/소진 → 복귀 → 이어 풀기 → 동시 배정', () => {
  const admin = migratorClient();
  const A = '0a000000-0000-4000-8000-00000000aa05';
  const B = '0b000000-0000-4000-8000-00000000bb05';
  let app: FastifyInstance;
  let fa: AcademyFixture;
  let ta: Client;
  let tb: Client;
  let s0: Client;
  let s1: Client;
  let url: string;
  let sessionId: string;
  let planId0: string;
  let planId1: string;
  const versions: Record<string, string> = {};
  let originUnit: string;
  let originAttempt: string;
  let originDoc: string;
  let originRequestId: string;
  let firstAssignmentId: string;
  let fbUnit1: string;
  let c4AssignmentId: string;
  let c4Unit: string;
  let c4Doc: string;

  const current = async (c: Client) => (await c.call('GET', '/api/v1/me/current-activity')).json();
  const live = async () =>
    (await ta.call('GET', `/api/v1/sessions/${sessionId}/live`)).json().students as {
      studentId: string;
      fallback: {
        active: { id: string; status: string; returnPending: boolean } | null;
        paused: { id: string }[];
        eligibleUnits: number;
        exhaustedAt: string | null;
        completedCount: number;
      };
      helpRequests: { id: string; unitExecutionId: string }[];
    }[];
  const draw = async (c: Client, docId: string, layerId: string, seq: number) => {
    const r = await c.call('POST', `/api/v1/ink/${docId}/operations`, {
      layerId,
      clientId: randomUUID(),
      operations: strokeOps(1, seq),
    });
    expect(r.statusCode, r.body).toBe(200);
  };
  const finish = async (
    c: Client,
    unit: { executionId: string; attempt: { inkDocumentId: string } },
  ) => {
    const u = (await c.call('GET', `/api/v1/units/${unit.executionId}`)).json().unit;
    const seq = (await c.call('GET', `/api/v1/ink/${unit.attempt.inkDocumentId}/snapshot`)).json()
      .latestSeq;
    const done = await c.call(
      'POST',
      `/api/v1/units/${unit.executionId}/complete`,
      { expectedRevision: u.revision, inkLatestSeq: seq },
      idem(),
    );
    expect(done.statusCode, done.body).toBe(200);
    const chk = await c.call(
      'POST',
      `/api/v1/units/${unit.executionId}/self-check`,
      { expectedRevision: done.json().unit.revision, result: 'CORRECT' },
      idem(),
    );
    expect(chk.statusCode, chk.body).toBe(200);
    return chk.json();
  };
  const setPolicy = async (
    planId: string,
    revision: number,
    autoEnabled: boolean,
    cands: { v: string; verified?: boolean }[],
  ) =>
    ta.call('PUT', `/api/v1/plans/${planId}/fallback`, {
      expectedRevision: revision,
      autoEnabled,
      candidates: cands.map((x) => ({
        blockVersionId: versions[x.v],
        teacherVerifiedPriorLearning: x.verified ?? true,
      })),
    });

  beforeAll(async () => {
    await purgeAcademies(admin, [A, B]);
    fa = await createAcademyFixture(admin, {
      academyId: A,
      name: '학원A',
      slug: 'a-fb',
      studentCount: 2,
    });
    const fb = await createAcademyFixture(admin, { academyId: B, name: '학원B', slug: 'b-fb' });
    app = await testApp();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    url = `ws://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/api/v1/realtime`;
    ta = new Client(app);
    tb = new Client(app);
    await loginTeacher(ta, fa);
    await loginTeacher(tb, fb);
    const t = await createTextbook(ta);
    for (const name of ['P0', 'P1', 'C1', 'C2', 'C3', 'C4', 'C5'])
      versions[name] = (await publishedBlock(ta, t.versionId, `대체 ${name}`)).id;
    const draft = await ta.call('POST', '/api/v1/blocks', {
      kind: 'CONCEPT',
      title: '개념(후보 불가)',
    });
    expect(draft.statusCode, draft.body).toBe(201);
    versions.CONCEPT = draft.json().id;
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
      blockVersionId: versions.P0!,
    });
    planId0 = a0.planId;
    const a1 = await assignBlockVersion(admin, {
      academyId: A,
      sessionId,
      studentId: fa.students[1]!.id,
      blockVersionId: versions.P1!,
    });
    planId1 = a1.planId;
    s0 = await studentClient(app, admin, fa, 0);
    s1 = await studentClient(app, admin, fa, 1);
    const act = await current(s0);
    originUnit = act.activity.unit.executionId;
    originAttempt = act.activity.unit.attempt.id;
    originDoc = act.activity.unit.attempt.inkDocumentId;
  });
  afterAll(async () => {
    await app.close();
    await purgeAcademies(admin, [A, B]);
    await admin.end();
  });

  it('후보 설정: 게시된 문제 블록만, 기학습 확인 플래그, revision, 오늘 계획 문항은 배정 가능 수에서 제외 (FALL-01 범위 확인)', async () => {
    const bad1 = await setPolicy(planId0, 0, true, [{ v: 'CONCEPT' }]);
    expect(bad1.statusCode, bad1.body).toBe(400);
    const r = await setPolicy(planId0, 0, true, [
      { v: 'P0' },
      { v: 'C1' },
      { v: 'C2', verified: false },
      { v: 'C3' },
    ]);
    expect(r.statusCode, r.body).toBe(200);
    const pol = r.json();
    expect(pol.autoEnabled).toBe(true);
    expect(pol.revision).toBe(1);
    expect(
      pol.candidates.map(
        (c: { title: string; eligibleUnits: number; teacherVerifiedPriorLearning: boolean }) => [
          c.title,
          c.eligibleUnits,
          c.teacherVerifiedPriorLearning,
        ],
      ),
    ).toEqual([
      ['대체 P0', 0, true], // 오늘 계획에 있는 문항
      ['대체 C1', 1, true],
      ['대체 C2', 1, false],
      ['대체 C3', 1, true],
    ]);
    const plan = (await ta.call('GET', `/api/v1/plans/${planId0}`)).json();
    expect(plan.fallback.candidates).toHaveLength(4);
    expect((await setPolicy(planId0, 0, true, [{ v: 'C1' }])).statusCode).toBe(409); // revision
    expect(
      (
        await tb.call('PUT', `/api/v1/plans/${planId0}/fallback`, {
          expectedRevision: 1,
          autoEnabled: true,
          candidates: [],
        })
      ).statusCode,
    ).toBe(404);
    const liveRows = await live();
    const me = liveRows.find((x) => x.studentId === fa.students[0]!.id)!;
    expect(me.fallback.eligibleUnits).toBe(2); // 확인된 후보 C1·C3 (C2는 미확인)
  });

  it('질문 접수 → 자동 배정 (RESERVED, 첫 확인 후보), 원래 질문 유지, 표시 확인 → ACTIVE·노출, 대체 중 새 질문은 분리 (FALL-01/03)', async () => {
    const act0 = await current(s0);
    await draw(s0, originDoc, act0.activity.unit.attempt.layerId, 1);
    const st = await openSock(url, s0.cookieHeader());
    await st.waitType('hello');
    await st.request({ type: 'subscribe', channel: `student:${fa.students[0]!.id}` });
    const req = await s0.call('POST', '/api/v1/help-requests', {}, idem());
    expect(req.statusCode, req.body).toBe(201);
    originRequestId = req.json().id;
    expect(req.json().unitExecutionId).toBe(originUnit);
    // 활동 변경(fallback) 알림
    await st.wait((e) => e.type === 'activity.changed' && e.reason === 'fallback', 3000);
    const act = await current(s0);
    expect(act.activity.fallback).toMatchObject({
      kind: 'NEW',
      status: 'RESERVED',
      originHelpRequestId: originRequestId,
      originBlockTitle: '대체 P0',
      returnCommandId: null,
    });
    expect(act.activity.blockTitle).toBe('대체 C1'); // P0는 오늘 계획이라 건너뛴다
    expect(act.outline.at(-1)).toMatchObject({ blockTitle: '대체 C1', fallback: true });
    firstAssignmentId = act.activity.fallback.assignmentId;
    fbUnit1 = act.activity.unit.executionId;
    expect(fbUnit1).not.toBe(originUnit);
    // 원래 질문은 OPEN 그대로
    const mine = (await s0.call('GET', '/api/v1/me/help-requests')).json();
    expect(mine.active.map((x: { id: string; status: string }) => [x.id, x.status])).toEqual([
      [originRequestId, 'OPEN'],
    ]);
    // 라이브: 진행 중 배정, 남은 단위 1 (C1 예약됨)
    let me = (await live()).find((x) => x.studentId === fa.students[0]!.id)!;
    expect(me.fallback.active).toMatchObject({ id: firstAssignmentId, status: 'RESERVED' });
    expect(me.fallback.eligibleUnits).toBe(1);
    const resv = await admin.query(
      `SELECT released_at FROM problem_reservations WHERE fallback_assignment_id = $1`,
      [firstAssignmentId],
    );
    expect(resv.rowCount).toBe(1);
    expect(resv.rows[0].released_at).toBeNull();
    // 표시 확인 → ACTIVE, 노출 기록, 예약은 노출로 전환
    const rendered = await s0.call('POST', `/api/v1/units/${fbUnit1}/rendered`);
    expect(rendered.statusCode, rendered.body).toBe(200);
    expect(rendered.json().assignment.status).toBe('ACTIVE');
    expect(
      (await s0.call('POST', `/api/v1/units/${fbUnit1}/rendered`)).json().assignment.status,
    ).toBe('ACTIVE'); // 멱등
    const exp = await admin.query(`SELECT source FROM problem_exposures WHERE student_id = $1`, [
      fa.students[0]!.id,
    ]);
    expect(exp.rows.map((r) => r.source).sort()).toEqual(['FALLBACK', 'PLAN']); // 원래 단위는 첫 획에서, 대체 단위는 표시에서
    expect(
      (
        await admin.query(
          `SELECT release_reason FROM problem_reservations WHERE fallback_assignment_id = $1`,
          [firstAssignmentId],
        )
      ).rows[0].release_reason,
    ).toBe('EXPOSED');
    // 대체 문제에서 ✋ → 새 요청(다른 단위), 원래 요청은 그대로
    const req2 = await s0.call('POST', '/api/v1/help-requests', {}, idem());
    expect(req2.statusCode, req2.body).toBe(201);
    expect(req2.json().id).not.toBe(originRequestId);
    expect(req2.json().unitExecutionId).toBe(fbUnit1);
    me = (await live()).find((x) => x.studentId === fa.students[0]!.id)!;
    expect(me.helpRequests.map((r) => r.unitExecutionId).sort()).toEqual(
      [fbUnit1, originUnit].sort(),
    );
    // 학생은 다른 학생의 대체 단위를 열 수 없다 (AUTH-02)
    expect((await s1.call('POST', `/api/v1/units/${fbUnit1}/rendered`)).statusCode).toBe(404);
    st.close();
  });

  it('대체 단위 완료 → 배정 COMPLETED → 아직 기다리는 중이면 다음 새 단위 자동 배정 → 소진 시 경보, 원래 단위로 복원 (FALL-05)', async () => {
    const act = await current(s0);
    await draw(s0, act.activity.unit.attempt.inkDocumentId, act.activity.unit.attempt.layerId, 1);
    const r1 = await finish(s0, act.activity.unit);
    expect(r1.blockCompleted).toBe(true);
    const a1 = await admin.query(`SELECT status FROM fallback_assignments WHERE id = $1`, [
      firstAssignmentId,
    ]);
    expect(a1.rows[0].status).toBe('COMPLETED');
    const next = await current(s0);
    expect(next.activity.fallback).toMatchObject({ kind: 'NEW', status: 'RESERVED' });
    expect(next.activity.blockTitle).toBe('대체 C3'); // C2는 미확인이라 건너뛴다
    await s0.call('POST', `/api/v1/units/${next.activity.unit.executionId}/rendered`);
    await draw(s0, next.activity.unit.attempt.inkDocumentId, next.activity.unit.attempt.layerId, 1);
    await finish(s0, next.activity.unit);
    // 더 이상 후보 없음 → 원래 단위로, 정책에 소진 기록
    const back = await current(s0);
    expect(back.activity.fallback).toBeNull();
    expect(back.activity.unit.executionId).toBe(originUnit);
    expect(back.activity.unit.attempt.id).toBe(originAttempt);
    expect(back.activity.unit.status).toBe('SOLVING');
    const me = (await live()).find((x) => x.studentId === fa.students[0]!.id)!;
    expect(me.fallback.active).toBeNull();
    expect(me.fallback.exhaustedAt).not.toBeNull();
    expect(me.fallback.completedCount).toBe(2);
    expect(me.fallback.eligibleUnits).toBe(0);
    // 원래 질문은 여전히 OPEN (대체학습 완료는 해결이 아니다)
    const mine = (await s0.call('GET', '/api/v1/me/help-requests')).json();
    expect(mine.active.some((x: { id: string }) => x.id === originRequestId)).toBe(true);
    // 수동 배정도 409 NO_ELIGIBLE_FALLBACK
    const manual = await ta.call(
      'POST',
      '/api/v1/fallback-assignments',
      { mode: 'NEW', studentId: fa.students[0]!.id },
      idem(),
    );
    expect(manual.statusCode, manual.body).toBe(409);
    expect(manual.json().code).toBe('NO_ELIGIBLE_FALLBACK');
  });

  it('수동 배정·취소: 취소된 예약은 풀리고 노출로 남지 않아 같은 문제를 다시 배정할 수 있다. 권한 (FALL-01/05)', async () => {
    const r = await setPolicy(planId0, 1, true, [{ v: 'C1' }, { v: 'C3' }, { v: 'C4' }]);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().exhaustedAt).not.toBeNull();
    expect(
      (
        await s0.call(
          'POST',
          '/api/v1/fallback-assignments',
          { mode: 'NEW', studentId: fa.students[0]!.id },
          idem(),
        )
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await tb.call(
          'POST',
          '/api/v1/fallback-assignments',
          { mode: 'NEW', studentId: fa.students[0]!.id },
          idem(),
        )
      ).statusCode,
    ).toBe(404);
    const m1 = await ta.call(
      'POST',
      '/api/v1/fallback-assignments',
      { mode: 'NEW', studentId: fa.students[0]!.id },
      idem(),
    );
    expect(m1.statusCode, m1.body).toBe(201);
    expect(m1.json()).toMatchObject({
      kind: 'NEW',
      status: 'RESERVED',
      blockTitle: '대체 C4',
      createdBy: 'MEMBER',
    });
    expect(
      (await ta.call('GET', `/api/v1/plans/${planId0}`)).json().fallback.exhaustedAt,
    ).toBeNull(); // 배정 성공으로 소진 해제
    // 진행 중이면 또 배정 못 함
    expect(
      (
        await ta.call(
          'POST',
          '/api/v1/fallback-assignments',
          { mode: 'NEW', studentId: fa.students[0]!.id },
          idem(),
        )
      ).statusCode,
    ).toBe(409);
    // 표시 전 취소 → 예약 CANCELED, 노출 없음
    expect(
      (await tb.call('POST', `/api/v1/fallback-assignments/${m1.json().id}/cancel`, {}, idem()))
        .statusCode,
    ).toBe(404);
    const cancel = await ta.call(
      'POST',
      `/api/v1/fallback-assignments/${m1.json().id}/cancel`,
      {},
      idem(),
    );
    expect(cancel.statusCode, cancel.body).toBe(200);
    expect(cancel.json().status).toBe('CANCELED');
    expect(
      (
        await admin.query(
          `SELECT release_reason FROM problem_reservations WHERE fallback_assignment_id = $1`,
          [m1.json().id],
        )
      ).rows[0].release_reason,
    ).toBe('CANCELED');
    const c4spid = await admin.query(
      `SELECT ps.stable_problem_id FROM block_units u JOIN unit_problems up ON up.unit_id = u.id JOIN problem_sources ps ON ps.id = up.problem_source_id WHERE u.block_version_id = $1`,
      [versions.C4],
    );
    expect(
      (
        await admin.query(
          `SELECT 1 FROM problem_exposures WHERE student_id = $1 AND stable_problem_id = $2`,
          [fa.students[0]!.id, c4spid.rows[0].stable_problem_id],
        )
      ).rowCount,
    ).toBe(0);
    expect((await current(s0)).activity.fallback).toBeNull();
    // 같은 문제를 다시 배정할 수 있다
    const m2 = await ta.call(
      'POST',
      '/api/v1/fallback-assignments',
      { mode: 'NEW', studentId: fa.students[0]!.id },
      idem(),
    );
    expect(m2.statusCode, m2.body).toBe(201);
    expect(m2.json().blockTitle).toBe('대체 C4');
    c4AssignmentId = m2.json().id;
    const act = await current(s0);
    c4Unit = act.activity.unit.executionId;
    c4Doc = act.activity.unit.attempt.inkDocumentId;
    expect(c4Unit).toBe(m2.json().unitExecutionId);
  });

  it('복귀 명령: 같은 commandId 재전송, 학생 적용 확인 후 PAUSED, 원래 문제·필기 그대로, 이어 풀기는 새 노출 없이 같은 수행 (FALL-04/06)', async () => {
    await s0.call('POST', `/api/v1/units/${c4Unit}/rendered`);
    const act = await current(s0);
    await draw(s0, c4Doc, act.activity.unit.attempt.layerId, 1);
    const st = await openSock(url, s0.cookieHeader());
    await st.waitType('hello');
    await st.request({ type: 'subscribe', channel: `student:${fa.students[0]!.id}` });
    const r1 = await ta.call(
      'POST',
      `/api/v1/fallback-assignments/${c4AssignmentId}/return`,
      {},
      idem(),
    );
    expect(r1.statusCode, r1.body).toBe(200);
    const commandId = r1.json().commandId as string;
    expect(commandId).toBeTruthy();
    expect(r1.json().assignment.returnPending).toBe(true);
    const evt = (await st.waitType('activity.return_requested')) as Extract<
      RealtimeServerEvent,
      { type: 'activity.return_requested' }
    >;
    expect(evt).toMatchObject({ assignmentId: c4AssignmentId, commandId });
    const r2 = await ta.call(
      'POST',
      `/api/v1/fallback-assignments/${c4AssignmentId}/return`,
      {},
      idem(),
    );
    expect(r2.json().commandId).toBe(commandId); // 두 번 보내도 같은 명령
    const pending = await current(s0);
    expect(pending.activity.fallback).toMatchObject({
      assignmentId: c4AssignmentId,
      returnCommandId: commandId,
    });
    expect(
      (await live()).find((x) => x.studentId === fa.students[0]!.id)!.fallback.active,
    ).toMatchObject({ returnPending: true });
    // 잘못된 명령 ID → 409, 타 학생 → 404
    expect(
      (
        await s0.call('POST', `/api/v1/me/fallback/${c4AssignmentId}/return-applied`, {
          commandId: randomUUID(),
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (await s1.call('POST', `/api/v1/me/fallback/${c4AssignmentId}/return-applied`, { commandId }))
        .statusCode,
    ).toBe(404);
    const applied = await s0.call('POST', `/api/v1/me/fallback/${c4AssignmentId}/return-applied`, {
      commandId,
    });
    expect(applied.statusCode, applied.body).toBe(200);
    expect(applied.json().assignment.status).toBe('PAUSED');
    expect(
      (
        await s0.call('POST', `/api/v1/me/fallback/${c4AssignmentId}/return-applied`, { commandId })
      ).json().assignment.status,
    ).toBe('PAUSED'); // 멱등
    // 원래 문제로 복원: 같은 시도·필기 문서, 상태 그대로
    const back = await current(s0);
    expect(back.activity.fallback).toBeNull();
    expect(back.activity.unit.executionId).toBe(originUnit);
    expect(back.activity.unit.attempt.id).toBe(originAttempt);
    expect((await s0.call('GET', `/api/v1/ink/${originDoc}/snapshot`)).json().latestSeq).toBe(1);
    let me = (await live()).find((x) => x.studentId === fa.students[0]!.id)!;
    expect(me.fallback.active).toBeNull();
    expect(me.fallback.paused.map((p) => p.id)).toEqual([c4AssignmentId]);
    // 이어 풀기: 같은 수행·필기, 새 노출 없음, kind RESUME
    const exposuresBefore = (
      await admin.query(`SELECT count(*)::int AS n FROM problem_exposures WHERE student_id = $1`, [
        fa.students[0]!.id,
      ])
    ).rows[0].n;
    const resume = await ta.call(
      'POST',
      '/api/v1/fallback-assignments',
      { mode: 'RESUME', studentId: fa.students[0]!.id, assignmentId: c4AssignmentId },
      idem(),
    );
    expect(resume.statusCode, resume.body).toBe(201);
    expect(resume.json()).toMatchObject({
      kind: 'RESUME',
      status: 'ACTIVE',
      resumesAssignmentId: c4AssignmentId,
      unitExecutionId: c4Unit,
    });
    const again = await current(s0);
    expect(again.activity.fallback).toMatchObject({
      kind: 'RESUME',
      assignmentId: resume.json().id,
    });
    expect(again.activity.unit.executionId).toBe(c4Unit);
    expect((await s0.call('GET', `/api/v1/ink/${c4Doc}/snapshot`)).json().latestSeq).toBe(1); // 중단 전 획 보존
    expect(
      (
        await admin.query(
          `SELECT count(*)::int AS n FROM problem_exposures WHERE student_id = $1`,
          [fa.students[0]!.id],
        )
      ).rows[0].n,
    ).toBe(exposuresBefore);
    me = (await live()).find((x) => x.studentId === fa.students[0]!.id)!;
    expect(me.fallback.paused).toEqual([]); // 재개된 것은 목록에서 빠진다
    expect(me.fallback.active).toMatchObject({ id: resume.json().id, status: 'ACTIVE' });
    // 재개된 뒤 다시 이어 풀기 요청은 거부 (이미 진행 중)
    expect(
      (
        await ta.call(
          'POST',
          '/api/v1/fallback-assignments',
          { mode: 'RESUME', studentId: fa.students[0]!.id, assignmentId: c4AssignmentId },
          idem(),
        )
      ).statusCode,
    ).toBe(409);
    // 강사가 지도를 시작하면 복귀 명령이 자동으로 나간다 (재개입)
    const serve = await ta.call(
      'POST',
      '/api/v1/interventions/start',
      { studentId: fa.students[0]!.id },
      idem(),
    );
    expect(serve.statusCode, serve.body).toBe(201);
    const evt2 = (await st.waitType('activity.return_requested')) as Extract<
      RealtimeServerEvent,
      { type: 'activity.return_requested' }
    >;
    expect(evt2.assignmentId).toBe(resume.json().id);
    const applied2 = await s0.call(
      'POST',
      `/api/v1/me/fallback/${resume.json().id}/return-applied`,
      { commandId: evt2.commandId },
    );
    expect(applied2.json().assignment.status).toBe('PAUSED');
    expect((await current(s0)).activity.unit.executionId).toBe(originUnit);
    // 원래 질문은 지도 중(IN_SERVICE)으로 바뀌었지만 해결되지 않았다
    const mine = (await s0.call('GET', '/api/v1/me/help-requests')).json();
    expect(mine.active.find((x: { id: string }) => x.id === originRequestId)?.status).toBe(
      'IN_SERVICE',
    );
    st.close();
  });

  it('FALL-02: 같은 학생에게 두 배정이 동시에 들어와도 하나만 성공한다', async () => {
    const r = await setPolicy(planId1, 0, false, [{ v: 'C5' }]);
    expect(r.statusCode, r.body).toBe(200);
    const [x, y] = await Promise.all([
      ta.call(
        'POST',
        '/api/v1/fallback-assignments',
        { mode: 'NEW', studentId: fa.students[1]!.id },
        idem(),
      ),
      ta.call(
        'POST',
        '/api/v1/fallback-assignments',
        { mode: 'NEW', studentId: fa.students[1]!.id },
        idem(),
      ),
    ]);
    expect([x.statusCode, y.statusCode].sort()).toEqual([201, 409]);
    const rows = await admin.query(
      `SELECT count(*)::int AS n FROM fallback_assignments fa JOIN session_students ss ON ss.id = fa.session_student_id WHERE ss.student_id = $1`,
      [fa.students[1]!.id],
    );
    expect(rows.rows[0].n).toBe(1);
    const resv = await admin.query(
      `SELECT count(*)::int AS n FROM problem_reservations WHERE student_id = $1 AND released_at IS NULL`,
      [fa.students[1]!.id],
    );
    expect(resv.rows[0].n).toBe(1);
    // 자동 배정 꺼짐: 학생 1의 질문은 대체학습을 만들지 않는다
    await ta.call(
      'POST',
      `/api/v1/fallback-assignments/${(x.statusCode === 201 ? x : y).json().id}/cancel`,
      {},
      idem(),
    );
    const req = await s1.call('POST', '/api/v1/help-requests', {}, idem());
    expect(req.statusCode, req.body).toBe(201);
    expect((await current(s1)).activity.fallback).toBeNull();
  });
});
