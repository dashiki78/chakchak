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
  samplePng,
  studentClient,
  uploadAsset,
} from '../helpers/content.js';

/**
 * M3-3 독립 문제 세트 (02 §5, 03 §4, GRADE-03) + PLAN-01 네 종류 혼합 계획 2개 실제 수행 + 블록 이월.
 */
describe('독립 세트: 단위 편집 → 단위별 정답 → 게시 → 네 종류 계획 수행 → 이월', () => {
  const admin = migratorClient();
  const A = '0a000000-0000-4000-8000-00000000a701';
  const B = '0b000000-0000-4000-8000-00000000b701';
  let app: FastifyInstance;
  let fa: AcademyFixture;
  let ta: Client;
  let tb: Client;
  let s0: Client;
  let s1: Client;
  let s2: Client;
  let versionId: string;
  let p1: string;
  let p2: string;
  let setId: string;
  let conceptId: string;
  let videoId: string;
  let sources: { id: string }[];
  let plan0: string;
  let plan1: string;
  const pol = { progression: 'SELF_PROCEED', wrong: 'ALLOW_REVISE', teacherCheck: 'NONE' };

  const stroke = (x: number) => ({
    type: 'STROKE_ADD',
    operationId: randomUUID(),
    clientSeq: 1,
    strokeId: randomUUID(),
    payload: {
      style: { tool: 'PEN', color: '#172b35', width: 3 },
      points: [
        { x, y: 10 },
        { x: x + 50, y: 60 },
      ],
      complete: true,
    },
  });

  /** 학생이 현재 단위를 풀고(획 1개) 다 풀었어요 → 맞았어요. 완료된 단위 DTO를 돌려준다. */
  async function solveCurrentUnit(s: Client) {
    const act = (await s.call('GET', '/api/v1/me/current-activity')).json();
    const u = act.activity.unit;
    const ops = await s.call('POST', `/api/v1/ink/${u.attempt.inkDocumentId}/operations`, {
      layerId: u.attempt.layerId,
      clientId: randomUUID(),
      operations: [stroke(5)],
    });
    expect(ops.statusCode, ops.body).toBe(200);
    const fresh = (await s.call('GET', `/api/v1/units/${u.executionId}`)).json().unit;
    const done = await s.call(
      'POST',
      `/api/v1/units/${u.executionId}/complete`,
      { expectedRevision: fresh.revision, inkLatestSeq: ops.json().serverSeq },
      { 'idempotency-key': randomUUID() },
    );
    expect(done.statusCode, done.body).toBe(200);
    const check = await s.call(
      'POST',
      `/api/v1/units/${u.executionId}/self-check`,
      { expectedRevision: done.json().unit.revision, result: 'CORRECT' },
      { 'idempotency-key': randomUUID() },
    );
    expect(check.statusCode, check.body).toBe(200);
    expect(check.json().unit.status).toBe('COMPLETED');
    return { act, result: check.json() };
  }

  beforeAll(async () => {
    await purgeAcademies(admin, [A, B]);
    fa = await createAcademyFixture(admin, {
      academyId: A,
      name: '학원A',
      slug: 'a-set',
      studentCount: 3,
    });
    const fb = await createAcademyFixture(admin, { academyId: B, name: '학원B', slug: 'b-set' });
    app = await testApp();
    ta = new Client(app);
    tb = new Client(app);
    await loginTeacher(ta, fa);
    await loginTeacher(tb, fb);
    const t = await createTextbook(ta);
    versionId = t.versionId;
    p1 = (await publishedBlock(ta, versionId, '문제 P1')).id;
    p2 = (await publishedBlock(ta, versionId, '문제 P2')).id;
    const { sessionId } = await createSessionFixture(admin, {
      academyId: A,
      teacherMembershipId: fa.teacher.membershipId,
      studentIds: fa.students.map((s) => s.id),
    });
    await admin.query(
      `INSERT INTO student_plans (academy_id, session_student_id)
       SELECT academy_id, id FROM session_students WHERE session_id = $1 ON CONFLICT DO NOTHING`,
      [sessionId],
    );
    const plans = await admin.query<{ id: string; student_id: string }>(
      `SELECT sp.id, ss.student_id FROM student_plans sp JOIN session_students ss ON ss.id = sp.session_student_id WHERE ss.session_id = $1`,
      [sessionId],
    );
    plan0 = plans.rows.find((r) => r.student_id === fa.students[0]!.id)!.id;
    plan1 = plans.rows.find((r) => r.student_id === fa.students[1]!.id)!.id;
    s0 = await studentClient(app, admin, fa, 0);
    s1 = await studentClient(app, admin, fa, 1);
    s2 = await studentClient(app, admin, fa, 2);
  });
  afterAll(async () => {
    await app.close();
    await purgeAcademies(admin, [A, B]);
    await admin.end();
  });

  it('세트 초안에 페이지 단위·크롭 묶음 단위를 추가하고 라벨·순서·삭제를 편집한다', async () => {
    const r = await ta.call(
      'POST',
      '/api/v1/blocks',
      { kind: 'INDEPENDENT_SET', title: '프린트 1' },
      { 'idempotency-key': randomUUID() },
    );
    expect(r.statusCode, r.body).toBe(201);
    setId = r.json().id;
    expect(r.json().units).toEqual([]);

    const srcList = await ta.call('GET', '/api/v1/problem-sources');
    expect(srcList.statusCode).toBe(200);
    sources = srcList.json().problemSources;
    expect(sources.length).toBeGreaterThanOrEqual(2);

    const addPage = async (pageIndex: number, w = 800, h = 1100) => {
      const { assetId } = await uploadAsset(ta, 'PROBLEM_CROP', 'image/png', samplePng(w, h));
      return ta.call('POST', `/api/v1/block-versions/${setId}/units`, {
        unitKind: 'PAGE',
        textbookVersionId: versionId,
        pageIndex,
        rotation: 0,
        imageAssetId: assetId,
        imageWidth: w,
        imageHeight: h,
      });
    };
    const u0 = await addPage(0);
    expect(u0.statusCode, u0.body).toBe(201);
    expect(u0.json().units[0]).toMatchObject({ unitKind: 'PAGE', label: '1쪽', ordinal: 0 });
    expect(u0.json().units[0].problems[0].pageIndex).toBe(0);
    const u1 = await addPage(1);
    expect(u1.statusCode, u1.body).toBe(201);

    // 묶음: 크롭 2개를 한 필기 공간에
    const group = await uploadAsset(ta, 'PROBLEM_CROP', 'image/png', samplePng(640, 520));
    const g = await ta.call('POST', `/api/v1/block-versions/${setId}/units`, {
      unitKind: 'GROUP',
      label: '문제 1~2',
      problemSourceIds: [sources[0]!.id, sources[1]!.id],
      imageAssetId: group.assetId,
      imageWidth: 640,
      imageHeight: 520,
    });
    expect(g.statusCode, g.body).toBe(201);
    const gu = g.json().units[2];
    expect(gu).toMatchObject({ unitKind: 'GROUP', label: '문제 1~2', ordinal: 2 });
    expect(gu.problems).toHaveLength(2);
    expect(gu.problems[0].stableProblemId).toBeTruthy();

    // 검증: 이미 쓴 이미지 재사용 400, 페이지 범위 400, 타 학원 문항 404, 문제 블록에 단위 추가 409
    const reuse = await ta.call('POST', `/api/v1/block-versions/${setId}/units`, {
      unitKind: 'GROUP',
      label: 'x',
      problemSourceIds: [sources[0]!.id],
      imageAssetId: group.assetId,
      imageWidth: 640,
      imageHeight: 520,
    });
    expect(reuse.statusCode).toBe(400);
    expect((await addPage(99)).statusCode).toBe(400);
    const tbBook = await createTextbook(tb, 'B 교재');
    await publishedBlock(tb, tbBook.versionId, 'B 문제');
    const bSrc = (await tb.call('GET', '/api/v1/problem-sources')).json().problemSources[0];
    const img2 = await uploadAsset(ta, 'PROBLEM_CROP', 'image/png', samplePng(300, 200));
    const cross = await ta.call('POST', `/api/v1/block-versions/${setId}/units`, {
      unitKind: 'GROUP',
      label: 'x',
      problemSourceIds: [bSrc.id],
      imageAssetId: img2.assetId,
      imageWidth: 300,
      imageHeight: 200,
    });
    expect(cross.statusCode).toBe(404);
    const notSet = await ta.call('POST', `/api/v1/block-versions/${p1}/units`, {
      unitKind: 'GROUP',
      label: 'x',
      problemSourceIds: [sources[0]!.id],
      imageAssetId: img2.assetId,
      imageWidth: 300,
      imageHeight: 200,
    });
    expect(notSet.statusCode).toBe(409);
    expect((await tb.call('GET', `/api/v1/block-versions/${setId}`)).statusCode).toBe(404);

    // 라벨·순서·삭제
    const cur = (await ta.call('GET', `/api/v1/block-versions/${setId}`)).json();
    const [a, b, c] = cur.units;
    const renamed = await ta.call('PATCH', `/api/v1/block-versions/${setId}/units/${a.id}`, {
      label: '프린트 1쪽',
    });
    expect(renamed.json().units[0].label).toBe('프린트 1쪽');
    const stale = await ta.call('PUT', `/api/v1/block-versions/${setId}/units/order`, {
      unitIds: [c.id, a.id, b.id],
      expectedRevision: cur.revision,
    });
    expect(stale.statusCode).toBe(409);
    const reordered = await ta.call('PUT', `/api/v1/block-versions/${setId}/units/order`, {
      unitIds: [c.id, a.id, b.id],
      expectedRevision: renamed.json().revision,
    });
    expect(reordered.statusCode, reordered.body).toBe(200);
    expect(reordered.json().units.map((u: { id: string }) => u.id)).toEqual([c.id, a.id, b.id]);
    const del = await ta.call('DELETE', `/api/v1/block-versions/${setId}/units/${b.id}`);
    expect(del.statusCode, del.body).toBe(200);
    expect(del.json().units.map((u: { id: string; ordinal: number }) => [u.id, u.ordinal])).toEqual(
      [
        [c.id, 0],
        [a.id, 1],
      ],
    );
    const u3 = await addPage(2);
    expect(u3.json().units).toHaveLength(3);
    expect(u3.json().units[2].ordinal).toBe(2);
  });

  it('단위마다 정답이 따로 있어야 게시된다 (BLK-01). 강사 직접 확인 단위는 예외', async () => {
    const cur = (await ta.call('GET', `/api/v1/block-versions/${setId}`)).json();
    const blocked = await ta.call('POST', `/api/v1/block-versions/${setId}/publish`, {
      expectedRevision: cur.revision,
    });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().details.missingAnswerUnitIds).toHaveLength(3);
    // 단위 0·1에 서로 다른 정답 획, 단위 2는 강사 직접 확인
    for (const [i, x] of [
      [0, 100],
      [1, 200],
    ] as const) {
      const u = cur.units[i];
      const r = await ta.call('POST', `/api/v1/ink/${u.answer.inkDocumentId}/operations`, {
        layerId: u.answer.layerId,
        clientId: randomUUID(),
        operations: [stroke(x)],
      });
      expect(r.statusCode, r.body).toBe(200);
    }
    const direct = await ta.call(
      'PUT',
      `/api/v1/block-versions/${setId}/units/${cur.units[2].id}/answer`,
      {
        mode: 'TEACHER_DIRECT',
      },
    );
    expect(direct.statusCode).toBe(200);
    const fresh = (await ta.call('GET', `/api/v1/block-versions/${setId}`)).json();
    const pub = await ta.call('POST', `/api/v1/block-versions/${setId}/publish`, {
      expectedRevision: fresh.revision,
    });
    expect(pub.statusCode, pub.body).toBe(200);
    const units = pub.json().units;
    expect(units[0].answer.status).toBe('FIXED');
    expect(units[1].answer.status).toBe('FIXED');
    expect(units[0].answer.inkDocumentId).not.toBe(units[1].answer.inkDocumentId);
    expect(units[2].answerMode).toBe('TEACHER_DIRECT');
    // 게시 후 단위 추가·순서 변경 불가
    const after = await ta.call('PATCH', `/api/v1/block-versions/${setId}/units/${units[0].id}`, {
      label: 'x',
    });
    expect(after.statusCode).toBe(409);
    // 새 버전은 단위 3개와 정답을 복사
    const rev = await ta.call('POST', `/api/v1/block-versions/${setId}/revise`, undefined, {
      'idempotency-key': randomUUID(),
    });
    expect(rev.statusCode).toBe(201);
    expect(rev.json().units).toHaveLength(3);
    expect(rev.json().units[0].answer.hasStrokes).toBe(true);
  });

  it('PLAN-01: 네 종류를 서로 다른 순서로 섞은 계획 2개를 게시하고 학생 0이 끝까지 수행 (GRADE-03 단위별 정답)', async () => {
    const c = await ta.call(
      'POST',
      '/api/v1/blocks',
      { kind: 'CONCEPT', title: '개념 C' },
      { 'idempotency-key': randomUUID() },
    );
    conceptId = c.json().id;
    await ta.call('POST', `/api/v1/block-versions/${conceptId}/publish`, {
      expectedRevision: c.json().revision,
    });
    const v = await ta.call(
      'POST',
      '/api/v1/blocks',
      { kind: 'VIDEO', title: '영상 V' },
      { 'idempotency-key': randomUUID() },
    );
    videoId = v.json().id;
    const vc = await ta.call('PATCH', `/api/v1/block-versions/${videoId}`, {
      config: { source: { type: 'YOUTUBE', videoId: 'dQw4w9WgXcQ' }, startSec: 0, endSec: 30 },
      expectedRevision: v.json().revision,
    });
    const vp = await ta.call('POST', `/api/v1/block-versions/${videoId}/publish`, {
      expectedRevision: vc.json().revision,
    });
    expect(vp.statusCode, vp.body).toBe(200);

    const publishPlan = async (planId: string, order: string[]) => {
      const put = await ta.call('PUT', `/api/v1/plans/${planId}`, {
        expectedRevision: 0,
        blocks: order.map((id) => ({ blockVersionId: id, policy: pol })),
      });
      expect(put.statusCode, put.body).toBe(200);
      const pub = await ta.call('POST', `/api/v1/plans/${planId}/publish`, {
        expectedRevision: put.json().revision,
      });
      expect(pub.statusCode, pub.body).toBe(200);
      return pub.json();
    };
    await publishPlan(plan0, [conceptId, setId, videoId, p1]);
    await publishPlan(plan1, [p2, videoId, setId, conceptId]);

    // 학생 0: 개념 → 세트(3단위) → 영상 → 문제
    let act = (await s0.call('GET', '/api/v1/me/current-activity')).json();
    expect(act.outline.map((o: { blockKind: string }) => o.blockKind)).toEqual([
      'CONCEPT',
      'INDEPENDENT_SET',
      'VIDEO',
      'SINGLE_PROBLEM',
    ]);
    expect(act.activity.blockKind).toBe('CONCEPT');
    for (const cmd of ['start', 'complete']) {
      const cur = (await s0.call('GET', '/api/v1/me/current-activity')).json();
      const r = await ta.call(
        'POST',
        `/api/v1/block-executions/${cur.activity.blockExecutionId}/${cmd}`,
        { expectedRevision: cur.activity.revision },
        { 'idempotency-key': randomUUID() },
      );
      expect(r.statusCode, r.body).toBe(200);
    }
    act = (await s0.call('GET', '/api/v1/me/current-activity')).json();
    expect(act.activity.blockKind).toBe('INDEPENDENT_SET');
    expect(act.activity.unitPosition).toEqual({ index: 0, total: 3 });
    expect(act.activity.unit.unitKind).toBe('GROUP');
    expect(act.activity.unit.label).toBe('문제 1~2');
    // 페이지·묶음 이미지는 배정된 학생만 access
    const bg = act.activity.unit.backgroundAssetId;
    expect((await s0.call('GET', `/api/v1/assets/${bg}/access`)).statusCode).toBe(200);
    expect((await s2.call('GET', `/api/v1/assets/${bg}/access`)).statusCode).toBe(404);

    // GRADE-03: 단위 0의 정답은 x=100 획, 단위 1은 x=200 획. 채점 단계에서 자기 단위 정답만
    const u0 = act.activity.unit;
    const ops0 = await s0.call('POST', `/api/v1/ink/${u0.attempt.inkDocumentId}/operations`, {
      layerId: u0.attempt.layerId,
      clientId: randomUUID(),
      operations: [stroke(5)],
    });
    const fresh0 = (await s0.call('GET', `/api/v1/units/${u0.executionId}`)).json().unit;
    const done0 = await s0.call(
      'POST',
      `/api/v1/units/${u0.executionId}/complete`,
      { expectedRevision: fresh0.revision, inkLatestSeq: ops0.json().serverSeq },
      { 'idempotency-key': randomUUID() },
    );
    expect(done0.json().unit.status).toBe('SELF_CHECK');
    const ans0 = await s0.call('GET', `/api/v1/units/${u0.executionId}/answer`);
    expect(ans0.statusCode).toBe(200);
    expect(ans0.json().operations).toHaveLength(1);
    expect(ans0.json().operations[0].payload.points[0].x).toBe(100);
    const check0 = await s0.call(
      'POST',
      `/api/v1/units/${u0.executionId}/self-check`,
      { expectedRevision: done0.json().unit.revision, result: 'CORRECT' },
      { 'idempotency-key': randomUUID() },
    );
    expect(check0.json().unit.status).toBe('COMPLETED');
    expect(check0.json().blockCompleted).toBe(false);

    act = (await s0.call('GET', '/api/v1/me/current-activity')).json();
    expect(act.activity.blockKind).toBe('INDEPENDENT_SET');
    expect(act.activity.unitPosition).toEqual({ index: 1, total: 3 });
    expect(act.activity.unit.label).toBe('프린트 1쪽');
    expect(act.activity.unit.executionId).not.toBe(u0.executionId);
    const u1 = act.activity.unit;
    const ops1 = await s0.call('POST', `/api/v1/ink/${u1.attempt.inkDocumentId}/operations`, {
      layerId: u1.attempt.layerId,
      clientId: randomUUID(),
      operations: [stroke(5)],
    });
    const fresh1 = (await s0.call('GET', `/api/v1/units/${u1.executionId}`)).json().unit;
    const done1 = await s0.call(
      'POST',
      `/api/v1/units/${u1.executionId}/complete`,
      { expectedRevision: fresh1.revision, inkLatestSeq: ops1.json().serverSeq },
      { 'idempotency-key': randomUUID() },
    );
    const ans1 = await s0.call('GET', `/api/v1/units/${u1.executionId}/answer`);
    expect(ans1.json().operations[0].payload.points[0].x).toBe(200);
    expect(ans1.json().answerVersion).toBe(1);
    // 이미 완료된 단위 0의 정답은 여전히 단위 0 것, 단위 1 정답 문서 ID는 학생 DTO에 없다
    expect(
      (await s0.call('GET', `/api/v1/units/${u0.executionId}/answer`)).json().operations[0].payload
        .points[0].x,
    ).toBe(100);
    await s0.call(
      'POST',
      `/api/v1/units/${u1.executionId}/self-check`,
      { expectedRevision: done1.json().unit.revision, result: 'CORRECT' },
      { 'idempotency-key': randomUUID() },
    );

    act = (await s0.call('GET', '/api/v1/me/current-activity')).json();
    expect(act.activity.unitPosition).toEqual({ index: 2, total: 3 });
    expect(act.activity.unit.unitKind).toBe('PAGE');
    const last = await solveCurrentUnit(s0);
    expect(last.result.blockCompleted).toBe(true);

    // 영상 → 문제 → 모두 완료
    act = (await s0.call('GET', '/api/v1/me/current-activity')).json();
    expect(act.activity.blockKind).toBe('VIDEO');
    const vdone = await s0.call(
      'POST',
      `/api/v1/block-executions/${act.activity.blockExecutionId}/video/complete`,
      { expectedRevision: act.activity.revision, positionSec: 30 },
      { 'idempotency-key': randomUUID() },
    );
    expect(vdone.statusCode, vdone.body).toBe(200);
    act = (await s0.call('GET', '/api/v1/me/current-activity')).json();
    expect(act.activity.blockKind).toBe('SINGLE_PROBLEM');
    expect(act.activity.unitPosition).toEqual({ index: 0, total: 1 });
    await solveCurrentUnit(s0);
    act = (await s0.call('GET', '/api/v1/me/current-activity')).json();
    expect(act.activity).toBeNull();
    expect(act.outline.every((o: { status: string }) => o.status === 'COMPLETED')).toBe(true);
  });

  it('학생 1: 다른 순서(문제→영상→세트→개념)로 수행, 세트 도중 강사 이월 → 미완료 단위는 완료로 바뀌지 않고 다음 블록으로', async () => {
    let act = (await s1.call('GET', '/api/v1/me/current-activity')).json();
    expect(act.outline.map((o: { blockKind: string }) => o.blockKind)).toEqual([
      'SINGLE_PROBLEM',
      'VIDEO',
      'INDEPENDENT_SET',
      'CONCEPT',
    ]);
    expect(act.activity.blockTitle).toBe('문제 P2');
    await solveCurrentUnit(s1);
    act = (await s1.call('GET', '/api/v1/me/current-activity')).json();
    expect(act.activity.blockKind).toBe('VIDEO');
    await s1.call(
      'POST',
      `/api/v1/block-executions/${act.activity.blockExecutionId}/video/complete`,
      { expectedRevision: act.activity.revision, positionSec: 10 },
      { 'idempotency-key': randomUUID() },
    );
    act = (await s1.call('GET', '/api/v1/me/current-activity')).json();
    expect(act.activity.blockKind).toBe('INDEPENDENT_SET');
    const setExec = act.activity.blockExecutionId;
    // 단위 1개만 풀고 강사가 이월
    const first = await solveCurrentUnit(s1);
    expect(first.result.blockCompleted).toBe(false);
    act = (await s1.call('GET', '/api/v1/me/current-activity')).json();
    expect(act.activity.unitPosition).toEqual({ index: 1, total: 3 });
    const defer = await ta.call(
      'POST',
      `/api/v1/block-executions/${setExec}/defer`,
      { expectedRevision: act.activity.revision },
      { 'idempotency-key': randomUUID() },
    );
    expect(defer.statusCode, defer.body).toBe(200);
    expect(defer.json().status).toBe('DEFERRED');
    const units = await admin.query<{ status: string; teacher_result: string }>(
      `SELECT ue.status, ue.teacher_result FROM unit_executions ue JOIN block_units bu ON bu.id = ue.block_unit_id
        WHERE ue.block_execution_id = $1 ORDER BY bu.ordinal`,
      [setExec],
    );
    expect(units.rows).toEqual([
      { status: 'COMPLETED', teacher_result: 'PENDING' },
      { status: 'READY', teacher_result: 'DEFERRED' },
      { status: 'READY', teacher_result: 'DEFERRED' },
    ]);
    act = (await s1.call('GET', '/api/v1/me/current-activity')).json();
    expect(act.activity.blockKind).toBe('CONCEPT');
    expect(act.outline[2].status).toBe('DEFERRED');
    // 이월된 블록은 다시 이월·완료 명령 불가, 계획 화면에 DEFERRED·잠김
    const again = await ta.call(
      'POST',
      `/api/v1/block-executions/${setExec}/defer`,
      { expectedRevision: defer.json().revision },
      { 'idempotency-key': randomUUID() },
    );
    expect(again.json().status).toBe('DEFERRED');
    const plan = (await ta.call('GET', `/api/v1/plans/${plan1}`)).json();
    expect(plan.blocks[2].execution.status).toBe('DEFERRED');
    expect(plan.blocks[2].locked).toBe(true);
    const r = await ta.call(
      'POST',
      `/api/v1/block-executions/${act.activity.blockExecutionId}/complete`,
      { expectedRevision: act.activity.revision },
      { 'idempotency-key': randomUUID() },
    );
    expect(r.statusCode).toBe(200);
    act = (await s1.call('GET', '/api/v1/me/current-activity')).json();
    expect(act.activity).toBeNull();
    expect(act.outline.map((o: { status: string }) => o.status)).toEqual([
      'COMPLETED',
      'COMPLETED',
      'DEFERRED',
      'COMPLETED',
    ]);
  });
});
