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
import { openSock } from '../helpers/ws.js';
import { assignBlockVersion } from '../../src/db/assign.js';

const idem = () => ({ 'idempotency-key': randomUUID() });

/**
 * AUTH-01 전체 (M6): 학원 A의 모든 리소스 ID를 학원 B의 강사·원장·학생이 HTTP·WebSocket·signed URL 발급으로
 * 건드릴 때 하나도 새지 않는다. 존재 여부도 노출하지 않으므로 전부 404(또는 역할 403)다.
 * 쓰기 요청이 거부된 뒤 A의 데이터가 그대로인지도 확인한다.
 */
describe('두 학원 권한 누출 (AUTH-01 전체)', () => {
  const admin = migratorClient();
  const A = '0a000000-0000-4000-8000-00000000aa07';
  const B = '0b000000-0000-4000-8000-00000000bb07';
  let app: FastifyInstance;
  let fa: AcademyFixture;
  let ta: Client;
  let tb: Client;
  let dbDir: Client;
  let sB: Client;
  let url: string;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    await purgeAcademies(admin, [A, B]);
    fa = await createAcademyFixture(admin, { academyId: A, name: '학원A', slug: 'a-leak' });
    const fb = await createAcademyFixture(admin, { academyId: B, name: '학원B', slug: 'b-leak' });
    app = await testApp();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    url = `ws://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/api/v1/realtime`;
    ta = new Client(app);
    tb = new Client(app);
    dbDir = new Client(app);
    await loginTeacher(ta, fa);
    await loginTeacher(tb, fb);
    await loginTeacher(dbDir, { teacher: fb.director });
    // 학원 A의 자료 일체
    const t = await createTextbook(ta);
    ids.textbook = t.textbookId;
    ids.textbookVersion = t.versionId;
    ids.pdfAsset = t.pdfAssetId;
    const bv = await publishedBlock(ta, t.versionId, '누출 검사 문제');
    ids.blockVersion = bv.id;
    ids.unit = bv.units[0]!.id;
    ids.answerDoc = bv.units[0]!.answer.inkDocumentId;
    const sf = await createSessionFixture(admin, {
      academyId: A,
      teacherMembershipId: fa.teacher.membershipId,
      studentIds: [fa.students[0]!.id],
    });
    ids.session = sf.sessionId;
    ids.student = fa.students[0]!.id;
    const a = await assignBlockVersion(admin, {
      academyId: A,
      sessionId: sf.sessionId,
      studentId: ids.student,
      blockVersionId: bv.id,
    });
    ids.plan = a.planId;
    ids.blockExecution = a.blockExecutionId;
    ids.unitExecution = a.unitExecutionIds[0]!;
    const sA = await studentClient(app, admin, fa, 0);
    const act = (await sA.call('GET', '/api/v1/me/current-activity')).json();
    ids.attemptDoc = act.activity.unit.attempt.inkDocumentId;
    ids.attemptLayer = act.activity.unit.attempt.layerId;
    ids.cropAsset = act.activity.unit.backgroundAssetId;
    const w = await sA.call('POST', `/api/v1/ink/${ids.attemptDoc}/operations`, {
      layerId: ids.attemptLayer,
      clientId: randomUUID(),
      operations: strokeOps(1),
    });
    expect(w.statusCode).toBe(200);
    const help = await sA.call('POST', '/api/v1/help-requests', {}, idem());
    ids.helpRequest = help.json().id;
    const dev = await admin.query<{ device_id: string }>(
      `SELECT device_id FROM device_assignments WHERE student_id = $1 AND released_at IS NULL`,
      [ids.student],
    );
    ids.device = dev.rows[0]!.device_id;
    const fbp = await ta.call('PUT', `/api/v1/plans/${ids.plan}/fallback`, {
      expectedRevision: 0,
      autoEnabled: false,
      candidates: [],
    });
    expect(fbp.statusCode).toBe(200);
    const sup = await admin.query<{ id: string }>(
      `INSERT INTO support_requests (academy_id, session_id, student_id, created_by_membership_id) VALUES ($1, $2, $3, $4) RETURNING id`,
      [A, ids.session, ids.student, fa.director.membershipId],
    );
    ids.support = sup.rows[0]!.id;
    // 학원 B 학생(기기)도 하나
    sB = await studentClient(app, admin, fb, 0);
  });
  afterAll(async () => {
    await app.close();
    await purgeAcademies(admin, [A, B]);
    await admin.end();
  });

  it('학원 B 강사: A의 모든 리소스 읽기·쓰기 요청이 404로 거부된다 (존재 여부 비노출)', async () => {
    const reads: [string, string][] = [
      ['GET', `/api/v1/textbooks/${ids.textbook}`],
      ['GET', `/api/v1/block-versions/${ids.blockVersion}`],
      ['GET', `/api/v1/assets/${ids.pdfAsset}/access`],
      ['GET', `/api/v1/assets/${ids.cropAsset}/access`],
      ['GET', `/api/v1/ink/${ids.answerDoc}/snapshot`],
      ['GET', `/api/v1/ink/${ids.attemptDoc}/snapshot`],
      ['GET', `/api/v1/sessions/${ids.session}`],
      ['GET', `/api/v1/sessions/${ids.session}/live`],
      ['GET', `/api/v1/sessions/${ids.session}/report`],
      ['GET', `/api/v1/sessions/${ids.session}/help-requests`],
      ['GET', `/api/v1/sessions/${ids.session}/interventions`],
      ['GET', `/api/v1/sessions/${ids.session}/support-requests`],
      ['GET', `/api/v1/plans/${ids.plan}`],
      ['GET', `/api/v1/plans/${ids.plan}/copy-candidates`],
      ['GET', `/api/v1/units/${ids.unitExecution}`],
      ['GET', `/api/v1/units/${ids.unitExecution}/answer`],
    ];
    for (const [m, u] of reads) {
      const r = await tb.call(m as 'GET', u);
      expect(r.statusCode, `${m} ${u} → ${r.body}`).toBe(404);
    }
    const writes: [string, string, unknown][] = [
      ['PUT', `/api/v1/plans/${ids.plan}`, { expectedRevision: 1, blocks: [] }],
      ['POST', `/api/v1/plans/${ids.plan}/publish`, { expectedRevision: 1 }],
      [
        'PUT',
        `/api/v1/plans/${ids.plan}/fallback`,
        { expectedRevision: 1, autoEnabled: true, candidates: [] },
      ],
      ['POST', `/api/v1/sessions/${ids.session}/start`, undefined],
      ['POST', `/api/v1/sessions/${ids.session}/end`, undefined],
      ['POST', `/api/v1/sessions/${ids.session}/students`, { studentId: ids.student }],
      ['PUT', `/api/v1/sessions/${ids.session}/focus`, { studentId: null }],
      [
        'PUT',
        `/api/v1/sessions/${ids.session}/students/${ids.student}/summary`,
        { expectedRevision: 0, rpmHomework: 'x' },
      ],
      [
        'POST',
        `/api/v1/units/${ids.unitExecution}/review`,
        { expectedRevision: 0, result: 'PASSED' },
      ],
      ['POST', `/api/v1/block-executions/${ids.blockExecution}/defer`, { expectedRevision: 0 }],
      ['POST', `/api/v1/ink/${ids.attemptDoc}/layers`, { kind: 'TEACHER' }],
      [
        'POST',
        `/api/v1/ink/${ids.attemptDoc}/lease`,
        { layerId: ids.attemptLayer, takeover: true },
      ],
      [
        'POST',
        `/api/v1/ink/${ids.answerDoc}/operations`,
        { layerId: ids.attemptLayer, clientId: randomUUID(), operations: strokeOps(1, 9) },
      ],
      ['POST', `/api/v1/block-versions/${ids.blockVersion}/publish`, { expectedRevision: 0 }],
      ['POST', `/api/v1/block-versions/${ids.blockVersion}/revise`, {}],
      ['POST', `/api/v1/help-requests/${ids.helpRequest}/acknowledge`, {}],
      ['POST', `/api/v1/help-requests/${ids.helpRequest}/resolve`, {}],
      ['POST', `/api/v1/interventions/start`, { studentId: ids.student }],
      ['POST', `/api/v1/fallback-assignments`, { mode: 'NEW', studentId: ids.student }],
      ['POST', `/api/v1/devices/${ids.device}/assign`, { studentId: ids.student }],
      ['POST', `/api/v1/devices/${ids.device}/release`, undefined],
      ['POST', `/api/v1/support-requests/${ids.support}/acknowledge`, {}],
    ];
    for (const [m, u, body] of writes) {
      const r = await tb.call(m as 'POST', u, body, idem());
      expect([404, 403], `${m} ${u} → ${r.statusCode} ${r.body}`).toContain(r.statusCode);
    }
    // 원장 B의 지원 요청 생성도 A 수업에는 404
    expect(
      (
        await dbDir.call(
          'POST',
          '/api/v1/support-requests',
          { sessionId: ids.session, studentId: ids.student },
          idem(),
        )
      ).statusCode,
    ).toBe(404);
    // A의 데이터는 그대로
    const live = await ta.call('GET', `/api/v1/sessions/${ids.session}/live`);
    expect(live.statusCode).toBe(200);
    expect(live.json().session.status).toBe('SCHEDULED');
    const snap = (await ta.call('GET', `/api/v1/ink/${ids.answerDoc}/snapshot`)).json();
    expect(snap.operations).toHaveLength(2);
    const req = await admin.query(`SELECT status FROM help_requests WHERE id = $1`, [
      ids.helpRequest,
    ]);
    expect(req.rows[0].status).toBe('OPEN');
  });

  it('학원 B 목록 API에는 A의 항목이 하나도 없다', async () => {
    const lists: [string, string][] = [
      ['/api/v1/textbooks', 'textbooks'],
      ['/api/v1/blocks', 'blocks'],
      ['/api/v1/sessions', 'sessions'],
      ['/api/v1/students', 'students'],
      ['/api/v1/devices', 'devices'],
      ['/api/v1/problem-sources', 'problemSources'],
    ];
    for (const [u, key] of lists) {
      const r = await tb.call('GET', u);
      expect(r.statusCode, u).toBe(200);
      expect(JSON.stringify(r.json()[key] ?? r.json()), u).not.toContain(ids.student);
      expect(JSON.stringify(r.json()), u).not.toContain(ids.blockVersion);
      expect(JSON.stringify(r.json()), u).not.toContain(ids.session);
    }
    const dir = await dbDir.call('GET', '/api/v1/director/live');
    expect(JSON.stringify(dir.json())).not.toContain(ids.session);
  });

  it('학원 B 학생(기기): A의 문서·단위·자산·대체학습 전부 거부', async () => {
    const calls: [string, string, unknown][] = [
      ['GET', `/api/v1/ink/${ids.attemptDoc}/snapshot`, undefined],
      [
        'POST',
        `/api/v1/ink/${ids.attemptDoc}/operations`,
        { layerId: ids.attemptLayer, clientId: randomUUID(), operations: strokeOps(1, 7) },
      ],
      ['GET', `/api/v1/units/${ids.unitExecution}`, undefined],
      ['GET', `/api/v1/units/${ids.unitExecution}/answer`, undefined],
      [
        'POST',
        `/api/v1/units/${ids.unitExecution}/complete`,
        { expectedRevision: 0, inkLatestSeq: 1 },
      ],
      ['POST', `/api/v1/units/${ids.unitExecution}/rendered`, undefined],
      ['GET', `/api/v1/assets/${ids.cropAsset}/access`, undefined],
      ['POST', `/api/v1/help-requests/${ids.helpRequest}/cancel`, undefined],
    ];
    for (const [m, u, body] of calls) {
      const r = await sB.call(m as 'POST', u, body, m === 'POST' ? idem() : {});
      expect([404, 403], `${m} ${u} → ${r.statusCode} ${r.body}`).toContain(r.statusCode);
    }
  });

  it('WebSocket: B의 연결로 A의 채널을 구독하거나 A 문서에 획을 보낼 수 없다', async () => {
    const t = await openSock(url, tb.cookieHeader());
    const s = await openSock(url, sB.cookieHeader());
    await Promise.all([t.waitType('hello'), s.waitType('hello')]);
    for (const ch of [
      `session:${ids.session}`,
      `student:${ids.student}`,
      `ink:${ids.attemptDoc}`,
      `ink:${ids.answerDoc}`,
      `device:${ids.device}`,
    ]) {
      expect(await t.request({ type: 'subscribe', channel: ch }), ch).toMatchObject({
        type: 'error',
        code: 'NOT_FOUND',
      });
    }
    for (const ch of [`student:${ids.student}`, `ink:${ids.attemptDoc}`, `device:${ids.device}`]) {
      expect(await s.request({ type: 'subscribe', channel: ch }), ch).toMatchObject({
        type: 'error',
        code: 'NOT_FOUND',
      });
    }
    expect(
      await s.request({
        type: 'ink.operations',
        documentId: ids.attemptDoc,
        layerId: ids.attemptLayer,
        clientId: randomUUID(),
        operations: strokeOps(1, 8),
      }),
    ).toMatchObject({ type: 'error', code: 'NOT_FOUND' });
    t.close();
    s.close();
    const ops = await admin.query(
      `SELECT count(*)::int AS n FROM ink_operations WHERE document_id = $1`,
      [ids.attemptDoc],
    );
    expect(ops.rows[0].n).toBe(1);
  });
});
