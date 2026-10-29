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

describe('학생 풀이: 필기 → 다 풀었어요 → 정답 → 자가채점 → 수정 시도 (INK-01/02/05, GRADE-01/02, AUTH-02, BLK-03)', () => {
  const admin = migratorClient();
  const A = '0a000000-0000-4000-8000-00000000a501';
  const B = '0b000000-0000-4000-8000-00000000b501';
  let app: FastifyInstance;
  let fa: AcademyFixture;
  let fb: AcademyFixture;
  let ta: Client;
  let tb: Client;
  let s1: Client;
  let s2: Client;
  let sessionId: string;
  let blockVersionId: string;
  let exec1: string; // 학생1 수행
  let exec2: string; // 학생2 수행 (같은 블록)

  const activity = async (c: Client) => (await c.call('GET', '/api/v1/me/current-activity')).json();
  const post = (c: Client, docId: string, layerId: string, clientId: string, ops: unknown[]) =>
    c.call('POST', `/api/v1/ink/${docId}/operations`, { layerId, clientId, operations: ops });

  beforeAll(async () => {
    await purgeAcademies(admin, [A, B]);
    fa = await createAcademyFixture(admin, {
      academyId: A,
      name: '학원A',
      slug: 'a-solve',
      studentCount: 3,
    });
    fb = await createAcademyFixture(admin, { academyId: B, name: '학원B', slug: 'b-solve' });
    app = await testApp();
    ta = new Client(app);
    tb = new Client(app);
    await loginTeacher(ta, fa);
    await loginTeacher(tb, fb);
    const t = await createTextbook(ta);
    blockVersionId = (await publishedBlock(ta, t.versionId, '풀이 문제')).id;
    sessionId = (
      await createSessionFixture(admin, {
        academyId: A,
        teacherMembershipId: fa.teacher.membershipId,
        studentIds: fa.students.map((s) => s.id),
      })
    ).sessionId;
    exec1 = (
      await assignBlockVersion(admin, {
        academyId: A,
        sessionId,
        studentId: fa.students[0]!.id,
        blockVersionId,
      })
    ).unitExecutionIds[0]!;
    exec2 = (
      await assignBlockVersion(admin, {
        academyId: A,
        sessionId,
        studentId: fa.students[1]!.id,
        blockVersionId,
      })
    ).unitExecutionIds[0]!;
    s1 = await studentClient(app, admin, fa, 0);
    s2 = await studentClient(app, admin, fa, 1);
  });
  afterAll(async () => {
    await app.close();
    await purgeAcademies(admin, [A, B]);
    await admin.end();
  });

  it('BLK-03: 같은 블록을 받은 두 학생의 필기 문서가 다르고, 서로의 문서를 읽거나 쓸 수 없다 (AUTH-02)', async () => {
    const a1 = await activity(s1);
    const a2 = await activity(s2);
    const u1 = a1.activity.unit;
    const u2 = a2.activity.unit;
    expect(u1.executionId).toBe(exec1);
    expect(u2.executionId).toBe(exec2);
    expect(u1.attempt.inkDocumentId).not.toBe(u2.attempt.inkDocumentId);
    expect(u1.attempt).toMatchObject({ attemptNo: 1, selfResult: null });
    // 학생 DTO에 정답 문서 ID 없음
    const ak = await admin.query(
      `SELECT ak.ink_document_id FROM answer_keys ak JOIN block_units u ON u.id = ak.unit_id WHERE u.block_version_id = $1`,
      [blockVersionId],
    );
    expect(JSON.stringify(a1)).not.toContain(ak.rows[0].ink_document_id);

    expect(
      (await s2.call('GET', `/api/v1/ink/${u1.attempt.inkDocumentId}/snapshot`)).statusCode,
    ).toBe(404);
    const w = await post(
      s2,
      u1.attempt.inkDocumentId,
      u1.attempt.layerId,
      randomUUID(),
      strokeOps(1),
    );
    expect(w.statusCode).toBe(404);
    // 정답 문서는 학생에게 닫혀 있다
    expect(
      (await s1.call('GET', `/api/v1/ink/${ak.rows[0].ink_document_id}/snapshot`)).statusCode,
    ).toBe(404);
    // 타 학원 교사도 404
    expect(
      (await tb.call('GET', `/api/v1/ink/${u1.attempt.inkDocumentId}/snapshot`)).statusCode,
    ).toBe(404);
  });

  it('INK-01/05: 첫 획에 SOLVING, 재전송은 중복 처리, snapshot으로 복원', async () => {
    const u = (await activity(s1)).activity.unit;
    const clientId = randomUUID();
    const ops = strokeOps(2);
    const r1 = await post(s1, u.attempt.inkDocumentId, u.attempt.layerId, clientId, ops);
    expect(r1.statusCode, r1.body).toBe(200);
    expect(r1.json()).toMatchObject({ accepted: ops.map((o) => o.operationId), serverSeq: 2 });
    const r2 = await post(s1, u.attempt.inkDocumentId, u.attempt.layerId, clientId, ops);
    expect(r2.json()).toMatchObject({ accepted: [], serverSeq: 2 });
    expect(r2.json().duplicates).toHaveLength(2);

    const after = (await activity(s1)).activity.unit;
    expect(after.status).toBe('SOLVING');
    expect(after.revision).toBe(u.revision + 1);
    const be = await admin.query(`SELECT status FROM block_executions WHERE id = $1`, [
      (await activity(s1)).activity.blockExecutionId,
    ]);
    expect(be.rows[0].status).toBe('ACTIVE');

    const snap = await s1.call('GET', `/api/v1/ink/${u.attempt.inkDocumentId}/snapshot`);
    expect(snap.json()).toMatchObject({ purpose: 'ATTEMPT', writable: true, latestSeq: 2 });
    expect(snap.json().operations).toHaveLength(2);
    expect(snap.json().layers[0].kind).toBe('STUDENT');
    // 교사도 학생 필기를 읽을 수 있다 (M4 모니터링의 기반)
    expect(
      (await ta.call('GET', `/api/v1/ink/${u.attempt.inkDocumentId}/snapshot`)).statusCode,
    ).toBe(200);
  });

  it('다 풀었어요: 워터마크 불일치 409, 일치하면 SELF_CHECK, 그 뒤 필기 잠금·정답 열람', async () => {
    const u = (await activity(s1)).activity.unit;
    const stale = await s1.call('POST', `/api/v1/units/${exec1}/complete`, {
      expectedRevision: u.revision,
      inkLatestSeq: 1,
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().code).toBe('REVISION_CONFLICT');
    const ahead = await s1.call('POST', `/api/v1/units/${exec1}/complete`, {
      expectedRevision: u.revision,
      inkLatestSeq: 5,
    });
    expect(ahead.statusCode).toBe(409);
    expect(ahead.json().retryable).toBe(true);
    const wrongRev = await s1.call('POST', `/api/v1/units/${exec1}/complete`, {
      expectedRevision: u.revision + 7,
      inkLatestSeq: 2,
    });
    expect(wrongRev.statusCode).toBe(409);

    // 다른 학생이 내 수행을 완료시킬 수 없다
    expect(
      (
        await s2.call('POST', `/api/v1/units/${exec1}/complete`, {
          expectedRevision: u.revision,
          inkLatestSeq: 2,
        })
      ).statusCode,
    ).toBe(404);

    const key = randomUUID();
    const ok = await s1.call(
      'POST',
      `/api/v1/units/${exec1}/complete`,
      { expectedRevision: u.revision, inkLatestSeq: 2 },
      { 'idempotency-key': key },
    );
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().unit).toMatchObject({ status: 'SELF_CHECK', revision: u.revision + 1 });
    expect(ok.json().unit.attempt.completionRequestedAt).toBeTruthy();
    // 재전송(중복 클릭)은 같은 결과
    const again = await s1.call(
      'POST',
      `/api/v1/units/${exec1}/complete`,
      { expectedRevision: u.revision, inkLatestSeq: 2 },
      { 'idempotency-key': key },
    );
    expect(again.statusCode).toBe(200);
    expect(again.json().unit.revision).toBe(u.revision + 1);

    // 채점 중 필기 잠금
    const locked = await post(
      s1,
      u.attempt.inkDocumentId,
      u.attempt.layerId,
      randomUUID(),
      strokeOps(1, 50),
    );
    expect(locked.statusCode).toBe(409);
    expect(
      (await s1.call('GET', `/api/v1/ink/${u.attempt.inkDocumentId}/snapshot`)).json().writable,
    ).toBe(false);

    // 정답 열람 (GRADE-01: 이제 가능)
    const ans = await s1.call('GET', `/api/v1/units/${exec1}/answer`);
    expect(ans.statusCode).toBe(200);
    expect(ans.json().operations).toHaveLength(2);
    // 학생2는 아직 READY라 정답 불가
    expect((await s2.call('GET', `/api/v1/units/${exec2}/answer`)).json().code).toBe(
      'ANSWER_NOT_AVAILABLE',
    );
  });

  it('틀렸어요 → REVISING + 새 시도(이전 획 복사), 이전 시도 보존, 다시 완료 → 맞았어요 → COMPLETED', async () => {
    let u = (await activity(s1)).activity.unit;
    const firstDoc = u.attempt.inkDocumentId;
    const wrong = await s1.call('POST', `/api/v1/units/${exec1}/self-check`, {
      expectedRevision: u.revision,
      result: 'INCORRECT',
      revise: 'CONTINUE',
    });
    expect(wrong.statusCode, wrong.body).toBe(200);
    u = wrong.json().unit;
    expect(u).toMatchObject({ status: 'REVISING', previousAttempts: 1 });
    expect(u.attempt.attemptNo).toBe(2);
    expect(u.attempt.inkDocumentId).not.toBe(firstDoc);
    expect(u.attempt.selfResult).toBeNull();
    // 이전 시도: self_result 보존, 획 보존, 이제는 쓸 수 없음
    const prev = await admin.query(
      `SELECT self_result, (SELECT count(*)::int FROM ink_operations WHERE document_id = a.ink_document_id) AS n
         FROM attempts a WHERE a.unit_execution_id = $1 AND a.attempt_no = 1`,
      [exec1],
    );
    expect(prev.rows[0]).toEqual({ self_result: 'INCORRECT', n: 2 });
    const oldLayer = (await s1.call('GET', `/api/v1/ink/${firstDoc}/snapshot`)).json().layers[0].id;
    expect((await post(s1, firstDoc, oldLayer, randomUUID(), strokeOps(1, 90))).statusCode).toBe(
      409,
    );
    // 새 문서에 이전 획 복사됨 + 추가 필기 가능
    const snap = await s1.call('GET', `/api/v1/ink/${u.attempt.inkDocumentId}/snapshot`);
    expect(snap.json().operations).toHaveLength(2);
    expect(snap.json().writable).toBe(true);
    const clientId = randomUUID();
    const more = await post(
      s1,
      u.attempt.inkDocumentId,
      u.attempt.layerId,
      clientId,
      strokeOps(1, 1),
    );
    expect(more.statusCode, more.body).toBe(200);
    expect(more.json().serverSeq).toBe(3);

    const done = await s1.call('POST', `/api/v1/units/${exec1}/complete`, {
      expectedRevision: u.revision,
      inkLatestSeq: 3,
    });
    expect(done.statusCode, done.body).toBe(200);
    u = done.json().unit;
    expect(u.status).toBe('SELF_CHECK');
    const right = await s1.call('POST', `/api/v1/units/${exec1}/self-check`, {
      expectedRevision: u.revision,
      result: 'CORRECT',
    });
    expect(right.statusCode, right.body).toBe(200);
    expect(right.json()).toMatchObject({
      blockCompleted: true,
      unit: { status: 'COMPLETED', teacherResult: 'PENDING' },
    });
    expect(right.json().unit.attempt.selfResult).toBe('CORRECT');
    const act = await activity(s1);
    expect(act.activity).toBeNull();
    expect(act.outline[0].status).toBe('COMPLETED');
    // 완료 후 자가채점 재호출은 INVALID_TRANSITION
    const late = await s1.call('POST', `/api/v1/units/${exec1}/self-check`, {
      expectedRevision: right.json().unit.revision,
      result: 'CORRECT',
    });
    expect(late.statusCode).toBe(409);
    expect(late.json().code).toBe('INVALID_TRANSITION');
  });

  it('GRADE-02: 강사 확인 정책이면 맞아도 AWAITING_REVIEW, 강사 판정은 별도 필드. 학생은 review 호출 불가', async () => {
    const exec3 = (
      await assignBlockVersion(admin, {
        academyId: A,
        sessionId,
        studentId: fa.students[2]!.id,
        blockVersionId,
        policy: { teacherCheck: 'ALWAYS' },
      })
    ).unitExecutionIds[0]!;
    const s3 = await studentClient(app, admin, fa, 2);
    let u = (await activity(s3)).activity.unit;
    expect(u.policy.teacherCheck).toBe('ALWAYS');
    await post(s3, u.attempt.inkDocumentId, u.attempt.layerId, randomUUID(), strokeOps(1));
    u = (await activity(s3)).activity.unit;
    u = (
      await s3.call('POST', `/api/v1/units/${exec3}/complete`, {
        expectedRevision: u.revision,
        inkLatestSeq: 1,
      })
    ).json().unit;
    const r = await s3.call('POST', `/api/v1/units/${exec3}/self-check`, {
      expectedRevision: u.revision,
      result: 'CORRECT',
    });
    expect(r.json().unit).toMatchObject({ status: 'AWAITING_REVIEW', teacherResult: 'PENDING' });
    u = r.json().unit;
    // 학생은 판정 불가, 타 학원 교사 404
    expect(
      (
        await s3.call('POST', `/api/v1/units/${exec3}/review`, {
          expectedRevision: u.revision,
          result: 'PASSED',
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await tb.call('POST', `/api/v1/units/${exec3}/review`, {
          expectedRevision: u.revision,
          result: 'PASSED',
        })
      ).statusCode,
    ).toBe(404);
    // 담당 교사: 다시 풀기 → REVISING 새 시도, 이전 시도에 teacher_result RETRY
    const retry = await ta.call('POST', `/api/v1/units/${exec3}/review`, {
      expectedRevision: u.revision,
      result: 'RETRY',
    });
    expect(retry.statusCode, retry.body).toBe(200);
    expect(retry.json().unit).toMatchObject({
      status: 'REVISING',
      teacherResult: 'RETRY',
      previousAttempts: 1,
    });
    const prev = await admin.query(
      `SELECT self_result, teacher_result FROM attempts WHERE unit_execution_id = $1 AND attempt_no = 1`,
      [exec3],
    );
    expect(prev.rows[0]).toEqual({ self_result: 'CORRECT', teacher_result: 'RETRY' });
    // 다시 풀고 통과
    u = retry.json().unit;
    u = (
      await s3.call('POST', `/api/v1/units/${exec3}/complete`, {
        expectedRevision: u.revision,
        inkLatestSeq: 1,
      })
    ).json().unit;
    u = (
      await s3.call('POST', `/api/v1/units/${exec3}/self-check`, {
        expectedRevision: u.revision,
        result: 'CORRECT',
      })
    ).json().unit;
    expect(u.status).toBe('AWAITING_REVIEW');
    const pass = await ta.call('POST', `/api/v1/units/${exec3}/review`, {
      expectedRevision: u.revision,
      result: 'PASSED',
    });
    expect(pass.json().unit).toMatchObject({ status: 'COMPLETED', teacherResult: 'PASSED' });
    expect(pass.json().unit.attempt.selfResult).toBe('CORRECT');
    const events = await admin.query(
      `SELECT type FROM learning_events WHERE academy_id = $1 AND student_id = $2 ORDER BY id`,
      [A, fa.students[2]!.id],
    );
    // 확인 대기 진입 시 REVIEW 요청이 자동 생성·판정으로 해결된다 (M4-2). 단위 이벤트 순서는 그대로다.
    expect(events.rows.map((e) => e.type)).toEqual([
      'unit.complete_requested',
      'unit.self_checked',
      'help.review_requested',
      'help.resolved',
      'unit.reviewed',
      'unit.complete_requested',
      'unit.self_checked',
      'help.review_requested',
      'help.resolved',
      'unit.reviewed',
    ]);
  });
});
