import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { buildSamplePdf } from '../../apps/api/src/dev/sample-pdf.js';
import { placeholderPng } from '../../apps/api/src/dev/png.js';

/** E2E 공용: 시드 계정, 강사 API 클라이언트, fixture 학생 생성·정리 (M3). */
export const ACADEMY_A = 'a0000000-0000-4000-8000-000000000001';
export const PASSWORD = process.env.SEED_PASSWORD ?? 'chakchak-dev-1234';
export const TEACHER = { email: 'teacher-a@chakchak.local', password: PASSWORD };
const envPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.env');
if (existsSync(envPath)) process.loadEnvFile(envPath);
export const API = (process.env.E2E_BASE_URL ?? 'http://localhost:5173') + '/api/v1';
export const H = { 'X-Requested-With': 'chakchak' };
export const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures');

export async function loginTeacherApi(req: APIRequestContext) {
  const login = await req.post(`${API}/auth/login`, { headers: H, data: TEACHER });
  expect(login.ok(), await login.text()).toBeTruthy();
}

export async function uploadViaApi(
  req: APIRequestContext,
  kind: string,
  mime: string,
  bytes: Buffer,
  filename: string,
): Promise<string> {
  const intent = await req.post(`${API}/assets/upload-intents`, {
    headers: H,
    data: { kind, mime, sizeBytes: bytes.length, filename },
  });
  expect(intent.ok(), await intent.text()).toBeTruthy();
  const { assetId, uploadUrl, headers } = await intent.json();
  const put = await fetch(uploadUrl, { method: 'PUT', headers, body: new Uint8Array(bytes) });
  expect(put.status).toBe(200);
  const done = await req.post(`${API}/assets/${assetId}/complete`, { headers: H });
  expect((await done.json()).status).toBe('READY');
  return assetId as string;
}

/** 강사 API(로그인된 req)로 게시된 한 문제 블록을 만든다. 통합 테스트 helpers/content.ts와 같은 절차. */
export async function publishedProblemBlocks(
  req: APIRequestContext,
  titles: string[],
): Promise<{ ids: string[]; textbookTitle: string }> {
  const pdf = buildSamplePdf([{ heading: 'E2E plan', problems: ['1 + 1', '2 + 2'] }]);
  const pdfAssetId = await uploadViaApi(req, 'TEXTBOOK_PDF', 'application/pdf', pdf, 'plan.pdf');
  const textbookTitle = `E2E 계획 교재 ${Date.now()}`;
  const tb = await req.post(`${API}/textbooks`, {
    headers: { ...H, 'Idempotency-Key': crypto.randomUUID() },
    data: { title: textbookTitle, pdfAssetId, pageCount: 1 },
  });
  expect(tb.ok(), await tb.text()).toBeTruthy();
  const versionId = (await tb.json()).versions[0].id as string;
  const ids: string[] = [];
  for (const title of titles) {
    const cropAssetId = await uploadViaApi(
      req,
      'PROBLEM_CROP',
      'image/png',
      placeholderPng(640, 240),
      'c.png',
    );
    const crop = await req.post(`${API}/blocks/crops`, {
      headers: H,
      data: {
        textbookVersionId: versionId,
        pageIndex: 0,
        rotation: 0,
        rect: { x: 0.1, y: 0.2, width: 0.8, height: 0.12 },
        viewportConvention: 'rotated-page-top-left',
        cropAssetId,
        imageWidth: 640,
        imageHeight: 240,
        title,
      },
    });
    expect(crop.ok(), await crop.text()).toBeTruthy();
    const dto = await crop.json();
    const unit = dto.units[0];
    const ops = await req.post(`${API}/ink/${unit.answer.inkDocumentId}/operations`, {
      headers: H,
      data: {
        layerId: unit.answer.layerId,
        clientId: crypto.randomUUID(),
        operations: [
          {
            type: 'STROKE_ADD',
            operationId: crypto.randomUUID(),
            clientSeq: 1,
            strokeId: crypto.randomUUID(),
            payload: {
              style: { tool: 'PEN', color: '#172b35', width: 3 },
              points: [
                { x: 10, y: 10 },
                { x: 100, y: 60 },
              ],
              complete: true,
            },
          },
        ],
      },
    });
    expect(ops.ok(), await ops.text()).toBeTruthy();
    const fresh = await (await req.get(`${API}/block-versions/${dto.id}`)).json();
    const pub = await req.post(`${API}/block-versions/${dto.id}/publish`, {
      headers: H,
      data: { expectedRevision: fresh.revision },
    });
    expect(pub.ok(), await pub.text()).toBeTruthy();
    ids.push(dto.id);
  }
  return { ids, textbookTitle };
}

export interface FixtureStudent {
  studentId: string;
  name: string;
  sessionId: string;
  deviceId: string;
  cleanup: () => Promise<void>;
}

/** 오늘 수업에 새 fixture 학생을 추가하고(강사 API), 지정 기기 ID를 찾는다. cleanup이 학생과 하위 데이터를 지운다. */
export async function createFixtureStudent(
  req: APIRequestContext,
  deviceLoginId: string,
  namePrefix = 'E2E학생',
): Promise<FixtureStudent> {
  const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL_MIGRATOR, max: 1 });
  const name = `${namePrefix}${Date.now() % 100000}`;
  const student = await admin.query<{ id: string }>(
    `INSERT INTO students (academy_id, display_name, grade) VALUES ($1, $2, '중2') RETURNING id`,
    [ACADEMY_A, name],
  );
  const studentId = student.rows[0]!.id;
  const session = await admin.query<{ id: string }>(
    `SELECT id FROM lesson_sessions WHERE academy_id = $1 AND status <> 'ENDED' AND local_date = (now() AT TIME ZONE 'Asia/Seoul')::date
      ORDER BY starts_at DESC LIMIT 1`,
    [ACADEMY_A],
  );
  const device = await admin.query<{ id: string }>(
    `SELECT id FROM devices WHERE academy_id = $1 AND login_id = $2`,
    [ACADEMY_A, deviceLoginId],
  );
  if (!session.rows[0] || !device.rows[0])
    throw new Error(`시드의 오늘 수업과 기기(${deviceLoginId})가 필요합니다 (pnpm db:seed).`);
  const sessionId = session.rows[0].id;
  const add = await req.post(`${API}/sessions/${sessionId}/students`, {
    headers: H,
    data: { studentId },
  });
  expect(add.ok(), await add.text()).toBeTruthy();

  const cleanup = async () => {
    const c = await admin.connect();
    try {
      await c.query('BEGIN');
      await c.query(`DELETE FROM device_assignments WHERE student_id = $1`, [studentId]);
      await c.query(`DELETE FROM support_requests WHERE student_id = $1`, [studentId]);
      await c.query(
        `DELETE FROM session_summaries WHERE session_student_id IN (SELECT id FROM session_students WHERE student_id = $1)`,
        [studentId],
      );
      await c.query(`DELETE FROM problem_exposures WHERE student_id = $1`, [studentId]);
      await c.query(`DELETE FROM problem_reservations WHERE student_id = $1`, [studentId]);
      await c.query(
        `UPDATE fallback_assignments SET origin_block_execution_id = NULL, origin_unit_execution_id = NULL, origin_help_request_id = NULL
          WHERE session_student_id IN (SELECT id FROM session_students WHERE student_id = $1)`,
        [studentId],
      );
      await c.query(`DELETE FROM teaching_interventions WHERE student_id = $1`, [studentId]);
      await c.query(`DELETE FROM help_requests WHERE student_id = $1`, [studentId]);
      await c.query(
        `UPDATE unit_executions SET current_attempt_id = NULL WHERE block_execution_id IN
          (SELECT be.id FROM block_executions be JOIN session_students ss ON ss.id = be.session_student_id WHERE ss.student_id = $1)`,
        [studentId],
      );
      await c.query(`DELETE FROM learning_events WHERE student_id = $1`, [studentId]);
      await c.query(`DELETE FROM command_receipts WHERE academy_id = $1 AND actor_id = $2`, [
        ACADEMY_A,
        studentId,
      ]);
      const docs = await c.query<{ document_id: string }>(
        `SELECT DISTINCT document_id FROM ink_layers WHERE owner_student_id = $1`,
        [studentId],
      );
      const docIds = docs.rows.map((r) => r.document_id);
      await c.query(
        `DELETE FROM attempts WHERE unit_execution_id IN (SELECT ue.id FROM unit_executions ue JOIN block_executions be ON be.id = ue.block_execution_id JOIN session_students ss ON ss.id = be.session_student_id WHERE ss.student_id = $1)`,
        [studentId],
      );
      await c.query(
        `DELETE FROM unit_executions WHERE block_execution_id IN (SELECT be.id FROM block_executions be JOIN session_students ss ON ss.id = be.session_student_id WHERE ss.student_id = $1)`,
        [studentId],
      );
      await c.query(
        `DELETE FROM block_executions WHERE session_student_id IN (SELECT id FROM session_students WHERE student_id = $1)`,
        [studentId],
      );
      await c.query(
        `DELETE FROM fallback_assignments WHERE session_student_id IN (SELECT id FROM session_students WHERE student_id = $1)`,
        [studentId],
      );
      await c.query(
        `DELETE FROM fallback_candidates WHERE policy_id IN (SELECT fp.id FROM fallback_policies fp JOIN student_plans sp ON sp.id = fp.plan_id JOIN session_students ss ON ss.id = sp.session_student_id WHERE ss.student_id = $1)`,
        [studentId],
      );
      await c.query(
        `DELETE FROM fallback_policies WHERE plan_id IN (SELECT sp.id FROM student_plans sp JOIN session_students ss ON ss.id = sp.session_student_id WHERE ss.student_id = $1)`,
        [studentId],
      );
      await c.query(
        `DELETE FROM plan_blocks WHERE plan_id IN (SELECT sp.id FROM student_plans sp JOIN session_students ss ON ss.id = sp.session_student_id WHERE ss.student_id = $1)`,
        [studentId],
      );
      await c.query(
        `DELETE FROM student_plans WHERE session_student_id IN (SELECT id FROM session_students WHERE student_id = $1)`,
        [studentId],
      );
      await c.query(`DELETE FROM session_students WHERE student_id = $1`, [studentId]);
      await c.query(`DELETE FROM ink_operations WHERE document_id = ANY($1::uuid[])`, [docIds]);
      await c.query(`DELETE FROM ink_layers WHERE document_id = ANY($1::uuid[])`, [docIds]);
      await c.query(`DELETE FROM ink_documents WHERE id = ANY($1::uuid[])`, [docIds]);
      await c.query(`DELETE FROM students WHERE id = $1`, [studentId]);
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK');
      throw e;
    } finally {
      c.release();
      await admin.end();
    }
  };
  return { studentId, name, sessionId, deviceId: device.rows[0].id, cleanup };
}

export async function loginTeacherPage(page: Page) {
  await page.goto('/login');
  await page.getByPlaceholder('이메일').fill(TEACHER.email);
  await page.getByPlaceholder('비밀번호', { exact: true }).fill(TEACHER.password);
  await page.getByRole('button', { name: '로그인', exact: true }).click();
  await expect(page).toHaveURL(/\/teacher\/sessions/);
}

export async function loginTabletPage(page: Page, loginId: string) {
  await page.goto('/login');
  await page.getByPlaceholder('기기 아이디 (예: tablet-1)').fill(loginId);
  await page.getByPlaceholder('기기 비밀번호').fill(PASSWORD);
  await page.getByRole('button', { name: '이 태블릿 로그인' }).click();
  await expect(page.locator('.waiting-panel')).toBeVisible();
}

export async function assignDevice(
  req: APIRequestContext,
  deviceId: string,
  studentId: string,
  sessionId: string,
) {
  const r = await req.post(`${API}/devices/${deviceId}/assign`, {
    headers: { ...H, 'Idempotency-Key': crypto.randomUUID() },
    data: { studentId, sessionId },
  });
  expect(r.ok(), await r.text()).toBeTruthy();
}

export async function releaseDevice(req: APIRequestContext, deviceId: string) {
  const r = await req.post(`${API}/devices/${deviceId}/release`, {
    headers: { ...H, 'Idempotency-Key': crypto.randomUUID() },
  });
  expect(r.ok(), await r.text()).toBeTruthy();
}
