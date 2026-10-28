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
} from '../helpers/content.js';
import { assignBlockVersion } from '../../src/db/assign.js';

describe('학생 화면: 현재 활동·문제 이미지·정답 차단 (GRADE-01, AUTH-02)', () => {
  const admin = migratorClient();
  const A = '0a000000-0000-4000-8000-00000000a301';
  const B = '0b000000-0000-4000-8000-00000000b301';
  let app: FastifyInstance;
  let fa: AcademyFixture;
  let fb: AcademyFixture;
  let ta: Client;
  let tb: Client;
  let s1: Client;
  let s2: Client;
  let pdfAssetId: string;
  let blockVersionId: string;
  let unitExecutionId: string;
  let cropAssetId: string;

  beforeAll(async () => {
    await purgeAcademies(admin, [A, B]);
    fa = await createAcademyFixture(admin, { academyId: A, name: '학원A', slug: 'a-learn' });
    fb = await createAcademyFixture(admin, { academyId: B, name: '학원B', slug: 'b-learn' });
    app = await testApp();
    ta = new Client(app);
    tb = new Client(app);
    await loginTeacher(ta, fa);
    await loginTeacher(tb, fb);
    const t = await createTextbook(ta);
    pdfAssetId = t.pdfAssetId;
    const pub = await publishedBlock(ta, t.versionId, '배정 문제');
    blockVersionId = pub.id;
    const { sessionId } = await createSessionFixture(admin, {
      academyId: A,
      teacherMembershipId: fa.teacher.membershipId,
      studentIds: fa.students.map((s) => s.id),
    });
    const assigned = await assignBlockVersion(admin, {
      academyId: A,
      sessionId,
      studentId: fa.students[0]!.id,
      blockVersionId,
    });
    unitExecutionId = assigned.unitExecutionIds[0]!;
    s1 = await studentClient(app, admin, fa, 0);
    s2 = await studentClient(app, admin, fa, 1);
  });
  afterAll(async () => {
    await app.close();
    await purgeAcademies(admin, [A, B]);
    await admin.end();
  });

  it('현재 활동 DTO에는 문제 이미지와 자기 필기 포인터만 있고 정답 문서·PDF 정보가 없다', async () => {
    const r = await s1.call('GET', '/api/v1/me/current-activity');
    expect(r.statusCode, r.body).toBe(200);
    const body = r.json();
    expect(body.session).toBeTruthy();
    expect(body.activity).toMatchObject({
      blockKind: 'SINGLE_PROBLEM',
      blockTitle: '배정 문제',
      unit: {
        executionId: unitExecutionId,
        status: 'READY',
        logicalWidth: 640,
        attempt: { attemptNo: 1, selfResult: null },
      },
      position: { index: 0, total: 1 },
    });
    cropAssetId = body.activity.unit.backgroundAssetId;
    expect(cropAssetId).toBeTruthy();
    expect(body.activity.unit.attempt.inkDocumentId).toBeTruthy();
    const ak = await admin.query(
      `SELECT ak.ink_document_id FROM answer_keys ak JOIN block_units u ON u.id = ak.unit_id WHERE u.block_version_id = $1`,
      [blockVersionId],
    );
    const raw = r.body;
    expect(raw).not.toContain(ak.rows[0].ink_document_id);
    expect(raw).not.toContain('answerVersion');
    expect(raw).not.toContain(pdfAssetId);
    expect(raw).not.toContain('textbookVersion');

    // 배정이 없는 학생은 activity null
    const none = await s2.call('GET', '/api/v1/me/current-activity');
    expect(none.json().activity).toBeNull();
    expect(none.json().session).toBeTruthy();
  });

  it('학생은 배정된 크롭 이미지만 access 가능, 다른 학생·PDF는 404 (AUTH-02)', async () => {
    const ok = await s1.call('GET', `/api/v1/assets/${cropAssetId}/access`);
    expect(ok.statusCode).toBe(200);
    expect((await fetch(ok.json().url)).status).toBe(200);
    expect((await s2.call('GET', `/api/v1/assets/${cropAssetId}/access`)).statusCode).toBe(404);
    expect((await s1.call('GET', `/api/v1/assets/${pdfAssetId}/access`)).statusCode).toBe(404);
  });

  it('GRADE-01: 채점 전 정답 요청은 403 ANSWER_NOT_AVAILABLE, SELF_CHECK부터 해당 단위 정답만', async () => {
    const early = await s1.call('GET', `/api/v1/units/${unitExecutionId}/answer`);
    expect(early.statusCode).toBe(403);
    expect(early.json().code).toBe('ANSWER_NOT_AVAILABLE');
    const revealed = await admin.query(
      `SELECT answer_revealed_at FROM attempts WHERE unit_execution_id = $1`,
      [unitExecutionId],
    );
    expect(revealed.rows[0].answer_revealed_at).toBeNull();

    // (M2의 '다 풀었어요' 전이를 대신해) 상태를 직접 올린다
    await admin.query(`UPDATE unit_executions SET status = 'SELF_CHECK' WHERE id = $1`, [
      unitExecutionId,
    ]);
    const ok = await s1.call('GET', `/api/v1/units/${unitExecutionId}/answer`);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({
      unitExecutionId,
      answerVersion: 2,
      answerMode: 'HANDWRITTEN',
      logicalWidth: 640,
    });
    expect(ok.json().operations).toHaveLength(2);
    expect(ok.json().operations[0].type).toBe('STROKE_ADD');
    const after = await admin.query(
      `SELECT answer_revealed_at FROM attempts WHERE unit_execution_id = $1`,
      [unitExecutionId],
    );
    expect(after.rows[0].answer_revealed_at).not.toBeNull();

    // 다른 학생은 같은 학원이라도 404, 타 학원 교사도 404, 담당 교사는 200
    expect((await s2.call('GET', `/api/v1/units/${unitExecutionId}/answer`)).statusCode).toBe(404);
    expect((await tb.call('GET', `/api/v1/units/${unitExecutionId}/answer`)).statusCode).toBe(404);
    expect((await ta.call('GET', `/api/v1/units/${unitExecutionId}/answer`)).statusCode).toBe(200);
  });

  it('학생은 정답 ink 문서·블록 API에 직접 접근할 수 없다', async () => {
    const v = await ta.call('GET', `/api/v1/block-versions/${blockVersionId}`);
    const docId = v.json().units[0].answer.inkDocumentId;
    expect((await s1.call('GET', `/api/v1/ink/${docId}/snapshot`)).statusCode).toBe(404); // 정답 문서는 학생에게 존재하지 않는 것처럼
    expect((await s1.call('GET', `/api/v1/block-versions/${blockVersionId}`)).statusCode).toBe(401);
    expect((await s1.call('GET', '/api/v1/blocks')).statusCode).toBe(401);
  });
});
