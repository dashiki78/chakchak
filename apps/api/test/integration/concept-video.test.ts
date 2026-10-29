import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
  studentClient,
  uploadAsset,
} from '../helpers/content.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const TINY_MP4 = readFileSync(path.resolve(here, '../../../../tests/fixtures/tiny.mp4'));

/**
 * M3-2 개념 설명·동영상 블록 (02 §3): authoring·게시 검사, 세 종류를 섞은 계획(PLAN-01 일부),
 * 개념은 강사만 시작·종료, 동영상은 재생 위치 저장·복원·학생 완료, 영상 자산 접근 범위(AUTH-02).
 */
describe('개념 설명·동영상 블록: 제작 → 게시 → 계획 → 강사 시작/종료 → 영상 위치 저장·완료', () => {
  const admin = migratorClient();
  const A = '0a000000-0000-4000-8000-00000000a601';
  const B = '0b000000-0000-4000-8000-00000000b601';
  let app: FastifyInstance;
  let fa: AcademyFixture;
  let ta: Client;
  let tb: Client;
  let s1: Client;
  let s2: Client;
  let conceptId: string;
  let videoId: string;
  let videoAssetId: string;
  let problemId: string;
  let planId: string;
  let conceptExecId: string;
  let videoExecId: string;
  const pol = { progression: 'SELF_PROCEED', wrong: 'ALLOW_REVISE', teacherCheck: 'NONE' };

  beforeAll(async () => {
    await purgeAcademies(admin, [A, B]);
    fa = await createAcademyFixture(admin, { academyId: A, name: '학원A', slug: 'a-cv' });
    const fb = await createAcademyFixture(admin, { academyId: B, name: '학원B', slug: 'b-cv' });
    app = await testApp();
    ta = new Client(app);
    tb = new Client(app);
    await loginTeacher(ta, fa);
    await loginTeacher(tb, fb);
    const t = await createTextbook(ta);
    problemId = (await publishedBlock(ta, t.versionId, '문제 P')).id;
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
    const plan = await admin.query<{ id: string }>(
      `SELECT sp.id FROM student_plans sp JOIN session_students ss ON ss.id = sp.session_student_id
        WHERE ss.session_id = $1 AND ss.student_id = $2`,
      [sessionId, fa.students[0]!.id],
    );
    planId = plan.rows[0]!.id;
    s1 = await studentClient(app, admin, fa, 0);
    s2 = await studentClient(app, admin, fa, 1);
  });
  afterAll(async () => {
    await app.close();
    await purgeAcademies(admin, [A, B]);
    await admin.end();
  });

  it('개념 설명 블록: 만들기 → 메모 저장 → 게시. 설정은 종류별 스키마로 검사한다', async () => {
    const r = await ta.call(
      'POST',
      '/api/v1/blocks',
      { kind: 'CONCEPT', title: '일차방정식의 뜻' },
      { 'idempotency-key': randomUUID() },
    );
    expect(r.statusCode, r.body).toBe(201);
    const dto = r.json();
    conceptId = dto.id;
    expect(dto).toMatchObject({ kind: 'CONCEPT', status: 'DRAFT', units: [] });
    const upd = await ta.call('PATCH', `/api/v1/block-versions/${conceptId}`, {
      config: { teacherNotes: '등식의 성질', studentNotes: '교재 24쪽' },
      expectedRevision: dto.revision,
    });
    expect(upd.statusCode, upd.body).toBe(200);
    expect(upd.json().config).toEqual({ teacherNotes: '등식의 성질', studentNotes: '교재 24쪽' });
    // 동영상 설정을 개념 블록에 넣으면 거부 (알 수 없는 키는 무시되고 스키마 기본값)
    const bad = await ta.call('PATCH', `/api/v1/block-versions/${conceptId}`, {
      config: { teacherNotes: 'x'.repeat(2001) },
      expectedRevision: upd.json().revision,
    });
    expect(bad.statusCode).toBe(400);
    const pub = await ta.call('POST', `/api/v1/block-versions/${conceptId}/publish`, {
      expectedRevision: upd.json().revision,
    });
    expect(pub.statusCode, pub.body).toBe(200);
    expect(pub.json().status).toBe('PUBLISHED');
  });

  it('동영상 블록: 영상 없이는 게시 불가(409), MP4 업로드(매직 넘버 검증) 후 구간 설정·게시', async () => {
    const r = await ta.call(
      'POST',
      '/api/v1/blocks',
      { kind: 'VIDEO', title: '이항 설명 영상' },
      { 'idempotency-key': randomUUID() },
    );
    expect(r.statusCode, r.body).toBe(201);
    videoId = r.json().id;
    const noSource = await ta.call('POST', `/api/v1/block-versions/${videoId}/publish`, {
      expectedRevision: r.json().revision,
    });
    expect(noSource.statusCode).toBe(409);
    expect(noSource.json().message).toContain('영상이 없습니다');

    // 가짜 영상(PNG 내용)은 FAILED
    const fake = await uploadAsset(ta, 'VIDEO', 'video/mp4', Buffer.from('not a video'), {
      expectStatus: 'FAILED',
    });
    expect(fake.failureReason).toContain('형식');
    const real = await uploadAsset(ta, 'VIDEO', 'video/mp4', TINY_MP4);
    videoAssetId = real.assetId;

    const badRange = await ta.call('PATCH', `/api/v1/block-versions/${videoId}`, {
      config: { source: { type: 'ASSET', assetId: videoAssetId }, startSec: 2, endSec: 2 },
      expectedRevision: r.json().revision,
    });
    expect(badRange.statusCode).toBe(400);
    const failedAsset = await ta.call('PATCH', `/api/v1/block-versions/${videoId}`, {
      config: { source: { type: 'ASSET', assetId: fake.assetId }, startSec: 0, endSec: null },
      expectedRevision: r.json().revision,
    });
    expect(failedAsset.statusCode).toBe(200); // 초안에는 연결 가능
    const pubFailed = await ta.call('POST', `/api/v1/block-versions/${videoId}/publish`, {
      expectedRevision: failedAsset.json().revision,
    });
    expect(pubFailed.statusCode).toBe(409);
    expect(pubFailed.json().code).toBe('FILE_NOT_READY');

    const ok = await ta.call('PATCH', `/api/v1/block-versions/${videoId}`, {
      config: {
        source: { type: 'ASSET', assetId: videoAssetId },
        startSec: 1,
        endSec: 3,
        studentNotes: '공책에 따라 쓰세요',
      },
      expectedRevision: failedAsset.json().revision,
    });
    expect(ok.statusCode, ok.body).toBe(200);
    // YouTube ID 형식 검사
    const yt = await ta.call('PATCH', `/api/v1/block-versions/${videoId}`, {
      config: { source: { type: 'YOUTUBE', videoId: 'bad id' }, startSec: 0, endSec: null },
      expectedRevision: ok.json().revision,
    });
    expect(yt.statusCode).toBe(400);
    const pub = await ta.call('POST', `/api/v1/block-versions/${videoId}/publish`, {
      expectedRevision: ok.json().revision,
    });
    expect(pub.statusCode, pub.body).toBe(200);
    // 타 학원 강사는 이 블록을 볼 수 없다
    expect((await tb.call('GET', `/api/v1/block-versions/${videoId}`)).statusCode).toBe(404);
  });

  it('세 종류를 섞은 계획 게시 → 학생 현재 활동은 개념(unit 없음), 학생은 개념을 끝낼 수 없다', async () => {
    const put = await ta.call('PUT', `/api/v1/plans/${planId}`, {
      expectedRevision: 0,
      blocks: [
        { blockVersionId: conceptId, estimatedMinutes: 10, policy: pol },
        { blockVersionId: videoId, estimatedMinutes: 5, policy: pol },
        { blockVersionId: problemId, estimatedMinutes: 15, policy: pol },
      ],
    });
    expect(put.statusCode, put.body).toBe(200);
    const pub = await ta.call('POST', `/api/v1/plans/${planId}/publish`, {
      expectedRevision: put.json().revision,
    });
    expect(pub.statusCode, pub.body).toBe(200);
    const blocks = pub.json().blocks;
    conceptExecId = blocks[0].execution.id;
    videoExecId = blocks[1].execution.id;
    expect(blocks[0].execution.unitsTotal).toBe(0);
    expect(blocks[2].execution.unitsTotal).toBe(1);

    const act = (await s1.call('GET', '/api/v1/me/current-activity')).json();
    expect(act.activity).toMatchObject({
      blockKind: 'CONCEPT',
      blockTitle: '일차방정식의 뜻',
      status: 'NOT_STARTED',
      unit: null,
      video: null,
      concept: { studentNotes: '교재 24쪽', startedAt: null },
      position: { index: 0, total: 3 },
    });
    expect(act.outline.map((o: { blockKind: string }) => o.blockKind)).toEqual([
      'CONCEPT',
      'VIDEO',
      'SINGLE_PROBLEM',
    ]);
    // 강사 메모는 학생 DTO에 없다
    expect(JSON.stringify(act)).not.toContain('등식의 성질');

    const tryComplete = await s1.call(
      'POST',
      `/api/v1/block-executions/${conceptExecId}/video/complete`,
      { expectedRevision: act.activity.revision, positionSec: 0 },
      { 'idempotency-key': randomUUID() },
    );
    expect(tryComplete.statusCode).toBe(409);
    const tryProgress = await s1.call(
      'POST',
      `/api/v1/block-executions/${conceptExecId}/video/progress`,
      {
        positionSec: 3,
      },
    );
    expect(tryProgress.statusCode).toBe(409);
    // 아직 영상 블록이 배정된 학생이므로 영상 자산 access 가능, 다른 학생은 404
    expect((await s1.call('GET', `/api/v1/assets/${videoAssetId}/access`)).statusCode).toBe(200);
    expect((await s2.call('GET', `/api/v1/assets/${videoAssetId}/access`)).statusCode).toBe(404);
    expect((await ta.call('GET', `/api/v1/assets/${videoAssetId}/access`)).statusCode).toBe(200);
  });

  it('강사가 설명 시작 → ACTIVE(startedAt) → 설명 끝 → COMPLETED → 다음은 영상 (문제 블록은 강사 완료 불가)', async () => {
    const act0 = (await s1.call('GET', '/api/v1/me/current-activity')).json();
    const start = await ta.call(
      'POST',
      `/api/v1/block-executions/${conceptExecId}/start`,
      { expectedRevision: act0.activity.revision },
      { 'idempotency-key': randomUUID() },
    );
    expect(start.statusCode, start.body).toBe(200);
    expect(start.json()).toMatchObject({ status: 'ACTIVE' });
    expect(start.json().startedAt).toBeTruthy();
    const mid = (await s1.call('GET', '/api/v1/me/current-activity')).json();
    expect(mid.activity.status).toBe('ACTIVE');
    expect(mid.activity.concept.startedAt).toBeTruthy();

    const stale = await ta.call(
      'POST',
      `/api/v1/block-executions/${conceptExecId}/complete`,
      { expectedRevision: act0.activity.revision },
      { 'idempotency-key': randomUUID() },
    );
    expect(stale.statusCode).toBe(409);
    expect(stale.json().code).toBe('REVISION_CONFLICT');
    const key = randomUUID();
    const end = await ta.call(
      'POST',
      `/api/v1/block-executions/${conceptExecId}/complete`,
      { expectedRevision: start.json().revision },
      { 'idempotency-key': key },
    );
    expect(end.statusCode, end.body).toBe(200);
    expect(end.json().status).toBe('COMPLETED');
    const replay = await ta.call(
      'POST',
      `/api/v1/block-executions/${conceptExecId}/complete`,
      { expectedRevision: start.json().revision },
      { 'idempotency-key': key },
    );
    expect(replay.json().revision).toBe(end.json().revision);

    const next = (await s1.call('GET', '/api/v1/me/current-activity')).json();
    expect(next.activity).toMatchObject({
      blockKind: 'VIDEO',
      status: 'NOT_STARTED',
      unit: null,
      concept: null,
      video: {
        source: { type: 'ASSET', assetId: videoAssetId },
        startSec: 1,
        endSec: 3,
        studentNotes: '공책에 따라 쓰세요',
        positionSec: 0,
        positionSavedAt: null,
      },
      position: { index: 1, total: 3 },
    });
    // 문제 블록은 강사가 완료 처리할 수 없다
    const plan = (await ta.call('GET', `/api/v1/plans/${planId}`)).json();
    const problemExec = plan.blocks[2].execution;
    const nope = await ta.call(
      'POST',
      `/api/v1/block-executions/${problemExec.id}/complete`,
      { expectedRevision: problemExec.revision },
      { 'idempotency-key': randomUUID() },
    );
    expect(nope.statusCode).toBe(409);
    // 타 학원 강사: 404
    const cross = await tb.call(
      'POST',
      `/api/v1/block-executions/${videoExecId}/start`,
      { expectedRevision: 0 },
      { 'idempotency-key': randomUUID() },
    );
    expect(cross.statusCode).toBe(404);
    const ev = await admin.query(
      `SELECT type FROM learning_events WHERE academy_id = $1 AND student_id = $2 AND type IN ('concept.started','concept.ended') ORDER BY occurred_at`,
      [A, fa.students[0]!.id],
    );
    expect(ev.rows.map((r) => r.type)).toEqual(['concept.started', 'concept.ended']);
  });

  it('동영상: 재생 위치 저장(ACTIVE)·복원, 재생 실패는 완료 아님, 타 학생 404, 다 봤어요 → 문제 블록', async () => {
    const p1 = await s1.call('POST', `/api/v1/block-executions/${videoExecId}/video/progress`, {
      positionSec: 42,
    });
    expect(p1.statusCode, p1.body).toBe(200);
    expect(p1.json().status).toBe('ACTIVE');
    const restored = (await s1.call('GET', '/api/v1/me/current-activity')).json();
    expect(restored.activity.video.positionSec).toBe(42);
    expect(restored.activity.video.positionSavedAt).toBeTruthy();

    const other = await s2.call('POST', `/api/v1/block-executions/${videoExecId}/video/progress`, {
      positionSec: 1,
    });
    expect(other.statusCode).toBe(404);

    const failed = await s1.call('POST', `/api/v1/block-executions/${videoExecId}/video/progress`, {
      positionSec: 43,
      playbackFailed: true,
    });
    expect(failed.json().status).toBe('ACTIVE');
    const failEv = await admin.query(
      `SELECT 1 FROM learning_events WHERE academy_id = $1 AND student_id = $2 AND type = 'video.playback_failed'`,
      [A, fa.students[0]!.id],
    );
    expect(failEv.rowCount).toBe(1);

    const stale = await s1.call(
      'POST',
      `/api/v1/block-executions/${videoExecId}/video/complete`,
      { expectedRevision: 0, positionSec: 60 },
      { 'idempotency-key': randomUUID() },
    );
    expect(stale.statusCode).toBe(409);
    const done = await s1.call(
      'POST',
      `/api/v1/block-executions/${videoExecId}/video/complete`,
      { expectedRevision: failed.json().revision, positionSec: 60 },
      { 'idempotency-key': randomUUID() },
    );
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json().status).toBe('COMPLETED');
    const next = (await s1.call('GET', '/api/v1/me/current-activity')).json();
    expect(next.activity.blockKind).toBe('SINGLE_PROBLEM');
    expect(next.activity.unit).toBeTruthy();
    expect(next.activity.position).toEqual({ index: 2, total: 3 });
    // 완료된 영상에 늦게 온 위치 저장은 상태를 바꾸지 않는다
    const late = await s1.call('POST', `/api/v1/block-executions/${videoExecId}/video/progress`, {
      positionSec: 5,
    });
    expect(late.json().status).toBe('COMPLETED');
    const plan = (await ta.call('GET', `/api/v1/plans/${planId}`)).json();
    expect(plan.blocks.map((b: { execution: { status: string } }) => b.execution.status)).toEqual([
      'COMPLETED',
      'COMPLETED',
      'NOT_STARTED',
    ]);
  });
});
