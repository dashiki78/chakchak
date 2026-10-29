import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Client, testApp } from '../helpers/app.js';
import { migratorClient, purgeAcademies } from '../helpers/db.js';
import { createAcademyFixture, type AcademyFixture } from '../helpers/fixtures.js';
import {
  createCrop,
  createTextbook,
  loginTeacher,
  publishedBlock,
  strokeOps,
  studentClient,
} from '../helpers/content.js';
import { hashPassword } from '../../src/auth/password.js';

/**
 * M3-1 수업계획 편집·게시 (PLAN-01 재정렬·게시, PLAN-02 복사, 06 §5-5 시작 항목 보호, 권한).
 * 네 종류 블록을 섞은 PLAN-01 전체 통과는 개념·영상·독립 세트 authoring(M3-2/3) 뒤에 다시 검증한다.
 */
describe('수업계획: 수업 만들기 → 초안 편집 → 게시 → 게시 후 수정 → 복사', () => {
  const admin = migratorClient();
  const A = '0a000000-0000-4000-8000-00000000a501';
  const B = '0b000000-0000-4000-8000-00000000b501';
  let app: FastifyInstance;
  let fa: AcademyFixture;
  let fb: AcademyFixture;
  let ta: Client;
  let tb: Client;
  let da: Client;
  let other: Client; // 학원 A의 다른 강사 (담당 반 아님)
  let classId: string;
  let pub1: string;
  let pub2: string;
  let pub3: string;
  let draft1: string;
  let sessionId: string;
  let planId: string;
  let plan2Id: string;
  let planRevision = 0;
  let firstExecutionId: string;
  let s1: Client;

  const put = (id: string, body: unknown, c: Client = ta) =>
    c.call('PUT', `/api/v1/plans/${id}`, body);
  const pol = { progression: 'SELF_PROCEED', wrong: 'ALLOW_REVISE', teacherCheck: 'NONE' };
  const today = () => {
    const d = new Date(Date.now() + 9 * 3600_000);
    return d.toISOString().slice(0, 10);
  };
  const plusDays = (n: number) => {
    const d = new Date(Date.now() + 9 * 3600_000 + n * 86400_000);
    return d.toISOString().slice(0, 10);
  };

  beforeAll(async () => {
    await purgeAcademies(admin, [A, B]);
    fa = await createAcademyFixture(admin, {
      academyId: A,
      name: '학원A',
      slug: 'a-plan',
      studentCount: 3,
    });
    fb = await createAcademyFixture(admin, { academyId: B, name: '학원B', slug: 'b-plan' });
    app = await testApp();
    ta = new Client(app);
    tb = new Client(app);
    da = new Client(app);
    other = new Client(app);
    await loginTeacher(ta, fa);
    await loginTeacher(tb, fb);
    await loginTeacher(da, { teacher: fa.director });
    // 담당 반이 아닌 강사
    const hash = await hashPassword('test-password-1234');
    const u = await admin.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, display_name) VALUES ('other-a-plan@test.chakchak.local', $1, '다른 강사') RETURNING id`,
      [hash],
    );
    await admin.query(
      `INSERT INTO memberships (academy_id, user_id, role) VALUES ($1, $2, 'TEACHER')`,
      [A, u.rows[0]!.id],
    );
    await loginTeacher(other, {
      teacher: { email: 'other-a-plan@test.chakchak.local', password: 'test-password-1234' },
    });

    // 반·담당·등록 (학생 1·2만 등록, 학생 3은 미등록)
    const cls = await admin.query<{ id: string }>(
      `INSERT INTO classes (academy_id, name) VALUES ($1, '계획 테스트반') RETURNING id`,
      [A],
    );
    classId = cls.rows[0]!.id;
    await admin.query(
      `INSERT INTO class_teachers (academy_id, class_id, membership_id) VALUES ($1, $2, $3)`,
      [A, classId, fa.teacher.membershipId],
    );
    for (const s of fa.students.slice(0, 2))
      await admin.query(
        `INSERT INTO class_enrollments (academy_id, class_id, student_id) VALUES ($1, $2, $3)`,
        [A, classId, s.id],
      );

    const t = await createTextbook(ta);
    pub1 = (await publishedBlock(ta, t.versionId, '문제 1')).id;
    pub2 = (await publishedBlock(ta, t.versionId, '문제 2')).id;
    pub3 = (await publishedBlock(ta, t.versionId, '문제 3')).id;
    const d = await createCrop(ta, t.versionId, { title: '정답 없는 초안' });
    expect(d.statusCode).toBe(201);
    draft1 = d.json().id;
  });
  afterAll(async () => {
    await app.close();
    await purgeAcademies(admin, [A, B]);
    await admin.end();
  });

  it('수업 만들기: 반 등록 학생 전원에게 빈 초안 계획, 타 학원·비담당 강사는 볼 수 없다', async () => {
    const bad = await ta.call(
      'POST',
      '/api/v1/sessions',
      { classId, localDate: today(), studentIds: [fa.students[2]!.id] },
      { 'idempotency-key': randomUUID() },
    );
    expect(bad.statusCode).toBe(400); // 미등록 학생

    const r = await ta.call(
      'POST',
      '/api/v1/sessions',
      { classId, localDate: today(), startTime: '19:00', durationMinutes: 120 },
      { 'idempotency-key': randomUUID() },
    );
    expect(r.statusCode, r.body).toBe(201);
    const s = r.json();
    sessionId = s.id;
    expect(s.status).toBe('SCHEDULED');
    expect(s.students).toHaveLength(2);
    expect(s.students[0].plan).toMatchObject({ status: 'DRAFT', blockCount: 0 });
    planId = s.students.find((x: { studentId: string }) => x.studentId === fa.students[0]!.id).plan
      .id;

    const list = await ta.call('GET', '/api/v1/sessions');
    expect(list.json().sessions.map((x: { id: string }) => x.id)).toContain(sessionId);
    expect((await tb.call('GET', `/api/v1/sessions/${sessionId}`)).statusCode).toBe(404);
    expect((await other.call('GET', `/api/v1/sessions/${sessionId}`)).statusCode).toBe(403);
    expect((await other.call('GET', '/api/v1/sessions')).json().sessions).toHaveLength(0);
    expect((await da.call('GET', `/api/v1/sessions/${sessionId}`)).statusCode).toBe(200);
    // 반 담당이 아닌 강사는 그 반 수업을 만들 수 없다
    const forbidden = await other.call('POST', '/api/v1/sessions', {
      classId,
      localDate: plusDays(3),
    });
    expect(forbidden.statusCode).toBe(403);
  });

  it('PLAN-01 초안 편집: 임의 순서로 추가·재정렬, revision 충돌 409, 초안 블록도 초안 계획에는 허용', async () => {
    const r1 = await put(planId, {
      expectedRevision: 0,
      requiredGoal: '일차방정식 10문제',
      blocks: [
        { blockVersionId: pub1, estimatedMinutes: 15, policy: pol },
        { blockVersionId: draft1, estimatedMinutes: 10, policy: pol },
        { blockVersionId: pub2, estimatedMinutes: 20, policy: { ...pol, teacherCheck: 'ALWAYS' } },
      ],
    });
    expect(r1.statusCode, r1.body).toBe(200);
    const p1 = r1.json();
    expect(p1.revision).toBe(1);
    expect(p1.requiredGoal).toBe('일차방정식 10문제');
    expect(p1.totalEstimatedMinutes).toBe(45);
    expect(p1.blocks.map((b: { blockVersionId: string }) => b.blockVersionId)).toEqual([
      pub1,
      draft1,
      pub2,
    ]);
    expect(p1.blocks[1].versionStatus).toBe('DRAFT');
    expect(
      p1.blocks.every(
        (b: { execution: unknown; locked: boolean }) => b.execution === null && !b.locked,
      ),
    ).toBe(true);

    // 재정렬 + 정책 변경 (ID 유지)
    const [b1, b2, b3] = p1.blocks;
    const r2 = await put(planId, {
      expectedRevision: 1,
      blocks: [
        { id: b3.id, blockVersionId: pub2, estimatedMinutes: 20, policy: b3.policy },
        {
          id: b1.id,
          blockVersionId: pub1,
          estimatedMinutes: 15,
          policy: { ...pol, wrong: 'WAIT_TEACHER' },
        },
        { id: b2.id, blockVersionId: draft1, estimatedMinutes: 10, policy: pol },
      ],
    });
    expect(r2.statusCode, r2.body).toBe(200);
    const p2 = r2.json();
    expect(p2.blocks.map((b: { id: string }) => b.id)).toEqual([b3.id, b1.id, b2.id]);
    expect(p2.blocks.map((b: { ordinal: number }) => b.ordinal)).toEqual([0, 1, 2]);
    expect(p2.blocks[1].policy.wrong).toBe('WAIT_TEACHER');
    expect(p2.requiredGoal).toBe('일차방정식 10문제'); // undefined는 유지

    const stale = await put(planId, { expectedRevision: 1, blocks: [] });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().code).toBe('REVISION_CONFLICT');
    planRevision = p2.revision;
  });

  it('게시: 게시되지 않은 블록이 있으면 409와 목록, 제거 후 게시하면 수행 인스턴스 생성·학생 현재 활동 결정', async () => {
    const blocked = await ta.call('POST', `/api/v1/plans/${planId}/publish`, {
      expectedRevision: planRevision,
    });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().code).toBe('INVALID_TRANSITION');
    expect(blocked.json().details.unpublishedBlocks).toHaveLength(1);
    expect(blocked.json().details.unpublishedBlocks[0].blockVersionId).toBe(draft1);

    const cur = (await ta.call('GET', `/api/v1/plans/${planId}`)).json();
    const keep = cur.blocks.filter((b: { blockVersionId: string }) => b.blockVersionId !== draft1);
    const r = await put(planId, {
      expectedRevision: cur.revision,
      blocks: keep.map(
        (b: { id: string; blockVersionId: string; estimatedMinutes: number; policy: unknown }) => ({
          id: b.id,
          blockVersionId: b.blockVersionId,
          estimatedMinutes: b.estimatedMinutes,
          policy: b.policy,
        }),
      ),
    });
    expect(r.statusCode, r.body).toBe(200);

    // 학생은 아직 아무 활동도 없다
    s1 = await studentClient(app, admin, fa, 0);
    expect((await s1.call('GET', '/api/v1/me/current-activity')).json().activity).toBeNull();

    const key = randomUUID();
    const pub = await ta.call(
      'POST',
      `/api/v1/plans/${planId}/publish`,
      { expectedRevision: r.json().revision },
      { 'idempotency-key': key },
    );
    expect(pub.statusCode, pub.body).toBe(200);
    const pp = pub.json();
    expect(pp.status).toBe('PUBLISHED');
    expect(pp.publishedAt).toBeTruthy();
    expect(pp.blocks).toHaveLength(2);
    expect(
      pp.blocks.every(
        (b: { execution: { status: string } | null }) => b.execution?.status === 'NOT_STARTED',
      ),
    ).toBe(true);
    expect(pp.blocks.every((b: { locked: boolean }) => !b.locked)).toBe(true);
    const replay = await ta.call(
      'POST',
      `/api/v1/plans/${planId}/publish`,
      { expectedRevision: r.json().revision },
      { 'idempotency-key': key },
    );
    expect(replay.statusCode).toBe(200);
    expect(replay.json().revision).toBe(pp.revision);
    const again = await ta.call('POST', `/api/v1/plans/${planId}/publish`, {
      expectedRevision: pp.revision,
    });
    expect(again.statusCode).toBe(409);

    const ex = await admin.query(
      `SELECT be.status, ue.status AS ue_status FROM block_executions be JOIN unit_executions ue ON ue.block_execution_id = be.id
        WHERE be.session_student_id = $1`,
      [pp.sessionStudentId],
    );
    expect(ex.rows).toHaveLength(2);

    // 학생 현재 활동 = 첫 항목(문제 2), outline 2개
    const act = (await s1.call('GET', '/api/v1/me/current-activity')).json();
    expect(act.activity.blockTitle).toBe('문제 2');
    expect(act.activity.position).toEqual({ index: 0, total: 2 });
    expect(act.outline.map((o: { blockTitle: string }) => o.blockTitle)).toEqual([
      '문제 2',
      '문제 1',
    ]);
    firstExecutionId = act.activity.unit.executionId;
    planRevision = pp.revision;

    const sess = (await ta.call('GET', `/api/v1/sessions/${sessionId}`)).json();
    const st = sess.students.find((x: { plan: { id: string } }) => x.plan.id === planId);
    expect(st.plan.status).toBe('PUBLISHED');
    expect(st.progress).toEqual({ total: 2, completed: 0, active: 0 });
  });

  it('게시 후: 시작한 항목은 순서·제거 불가(409), 뒤의 미시작 항목만 교체·추가·제거되고 수행이 함께 바뀐다', async () => {
    // 학생이 첫 문제에 획을 쓴다 → 블록 ACTIVE
    const act = (await s1.call('GET', '/api/v1/me/current-activity')).json();
    const ops = await s1.call(
      'POST',
      `/api/v1/ink/${act.activity.unit.attempt.inkDocumentId}/operations`,
      {
        layerId: act.activity.unit.attempt.layerId,
        clientId: randomUUID(),
        operations: strokeOps(1),
      },
    );
    expect(ops.statusCode, ops.body).toBe(200);
    const cur = (await ta.call('GET', `/api/v1/plans/${planId}`)).json();
    expect(cur.blocks[0].execution.status).toBe('ACTIVE');
    expect(cur.blocks[0].locked).toBe(true);
    expect(cur.blocks[1].locked).toBe(false);
    const [active, pending] = cur.blocks;
    const asInput = (b: {
      id: string;
      blockVersionId: string;
      estimatedMinutes: number | null;
      policy: unknown;
    }) => ({
      id: b.id,
      blockVersionId: b.blockVersionId,
      estimatedMinutes: b.estimatedMinutes,
      policy: b.policy,
    });

    // 시작한 항목을 뒤로 보내기 → 409
    const reorder = await put(planId, {
      expectedRevision: cur.revision,
      blocks: [asInput(pending), asInput(active)],
    });
    expect(reorder.statusCode).toBe(409);
    expect(reorder.json().code).toBe('INVALID_TRANSITION');
    expect(reorder.json().details.lockedCount).toBe(1);
    // 시작한 항목 제거 → 409
    const remove = await put(planId, {
      expectedRevision: cur.revision,
      blocks: [asInput(pending)],
    });
    expect(remove.statusCode).toBe(409);
    // 게시된 계획에 초안 블록 → 409
    const draftIn = await put(planId, {
      expectedRevision: cur.revision,
      blocks: [asInput(active), asInput(pending), { blockVersionId: draft1, policy: pol }],
    });
    expect(draftIn.statusCode).toBe(409);
    expect(draftIn.json().details.unpublishedBlockVersionIds).toEqual([draft1]);

    // 미시작 항목(문제 1) 제거 + 문제 3 추가 → 수행도 함께 교체
    const ok = await put(planId, {
      expectedRevision: cur.revision,
      blocks: [asInput(active), { blockVersionId: pub3, estimatedMinutes: 25, policy: pol }],
    });
    expect(ok.statusCode, ok.body).toBe(200);
    const np = ok.json();
    expect(np.blocks.map((b: { blockVersionId: string }) => b.blockVersionId)).toEqual([
      pub2,
      pub3,
    ]);
    expect(np.blocks[0].execution.status).toBe('ACTIVE');
    expect(np.blocks[1].execution.status).toBe('NOT_STARTED');
    const gone = await admin.query(`SELECT 1 FROM block_executions WHERE plan_block_id = $1`, [
      pending.id,
    ]);
    expect(gone.rowCount).toBe(0);
    const stillThere = await admin.query(`SELECT 1 FROM unit_executions WHERE id = $1`, [
      firstExecutionId,
    ]);
    expect(stillThere.rowCount).toBe(1);

    // 학생 현재 활동은 그대로 문제 2, outline은 문제 2·문제 3
    const act2 = (await s1.call('GET', '/api/v1/me/current-activity')).json();
    expect(act2.activity.unit.executionId).toBe(firstExecutionId);
    expect(act2.outline.map((o: { blockTitle: string }) => o.blockTitle)).toEqual([
      '문제 2',
      '문제 3',
    ]);
    planRevision = np.revision;
  });

  it('PLAN-02 복사: 다른 날 수업의 초안 계획으로 블록 목록만 복사, 새 ID·수행 없음, 원래 수행은 그대로', async () => {
    const r = await ta.call(
      'POST',
      '/api/v1/sessions',
      { classId, localDate: plusDays(1), studentIds: [fa.students[0]!.id] },
      { 'idempotency-key': randomUUID() },
    );
    expect(r.statusCode, r.body).toBe(201);
    plan2Id = r.json().students[0].plan.id;

    const cands = (await ta.call('GET', `/api/v1/plans/${plan2Id}/copy-candidates`)).json()
      .candidates;
    expect(cands.map((c: { planId: string }) => c.planId)).toContain(planId);
    expect(cands.find((c: { planId: string }) => c.planId === planId).blockTitles).toEqual([
      '문제 2',
      '문제 3',
    ]);

    const copied = await ta.call(
      'POST',
      `/api/v1/plans/${plan2Id}/copy`,
      { expectedRevision: 0, fromPlanId: planId },
      { 'idempotency-key': randomUUID() },
    );
    expect(copied.statusCode, copied.body).toBe(200);
    const cp = copied.json();
    expect(cp.status).toBe('DRAFT');
    expect(cp.requiredGoal).toBe('일차방정식 10문제');
    expect(cp.blocks.map((b: { blockVersionId: string }) => b.blockVersionId)).toEqual([
      pub2,
      pub3,
    ]);
    expect(cp.blocks[1].estimatedMinutes).toBe(25);
    expect(cp.blocks.every((b: { execution: unknown }) => b.execution === null)).toBe(true);
    const srcIds = (await ta.call('GET', `/api/v1/plans/${planId}`))
      .json()
      .blocks.map((b: { id: string }) => b.id);
    for (const b of cp.blocks) expect(srcIds).not.toContain(b.id);
    // 원래 계획의 수행 기록은 그대로
    const src = (await ta.call('GET', `/api/v1/plans/${planId}`)).json();
    expect(src.blocks[0].execution.status).toBe('ACTIVE');
    // 게시된 계획으로는 복사 불가
    const bad = await ta.call('POST', `/api/v1/plans/${planId}/copy`, {
      expectedRevision: planRevision,
      fromPlanId: plan2Id,
    });
    expect(bad.statusCode).toBe(409);
  });

  it('권한: 학생·타 학원·비담당 강사는 계획을 바꿀 수 없고, 끝난 수업의 계획은 잠긴다', async () => {
    const cur = (await ta.call('GET', `/api/v1/plans/${planId}`)).json();
    const body = { expectedRevision: cur.revision, blocks: [] };
    expect((await s1.call('PUT', `/api/v1/plans/${planId}`, body)).statusCode).toBe(401);
    expect((await tb.call('GET', `/api/v1/plans/${planId}`)).statusCode).toBe(404);
    expect((await tb.call('PUT', `/api/v1/plans/${planId}`, body)).statusCode).toBe(404);
    expect((await other.call('GET', `/api/v1/plans/${planId}`)).statusCode).toBe(403);
    expect((await da.call('GET', `/api/v1/plans/${planId}`)).statusCode).toBe(200);
    // 타 학원 블록 버전은 404
    const tbBook = await createTextbook(tb, 'B 교재');
    const bBlock = (await publishedBlock(tb, tbBook.versionId, 'B 문제')).id;
    const cross = await put(plan2Id, {
      expectedRevision: (await ta.call('GET', `/api/v1/plans/${plan2Id}`)).json().revision,
      blocks: [{ blockVersionId: bBlock, policy: pol }],
    });
    expect(cross.statusCode).toBe(404);

    const started = await ta.call('POST', `/api/v1/sessions/${sessionId}/start`);
    expect(started.json().status).toBe('LIVE');
    const ended = await ta.call('POST', `/api/v1/sessions/${sessionId}/end`);
    expect(ended.json().status).toBe('ENDED');
    const after = (await ta.call('GET', `/api/v1/plans/${planId}`)).json();
    const locked = await put(planId, {
      expectedRevision: after.revision,
      blocks: after.blocks.map(
        (b: {
          id: string;
          blockVersionId: string;
          estimatedMinutes: number | null;
          policy: unknown;
        }) => ({
          id: b.id,
          blockVersionId: b.blockVersionId,
          estimatedMinutes: b.estimatedMinutes,
          policy: b.policy,
        }),
      ),
    });
    expect(locked.statusCode).toBe(409);
    // 종료된 수업은 학생 현재 활동에서 빠진다 (내일 수업만 남는다)
    const me = (await s1.call('GET', '/api/v1/me/current-activity')).json();
    expect(me.session.id).not.toBe(sessionId);
    expect(me.activity).toBeNull();
  });
});
