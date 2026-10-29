import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { buildSamplePdf } from '../../apps/api/src/dev/sample-pdf.js';
import { placeholderPng } from '../../apps/api/src/dev/png.js';

/**
 * M3-1 종단 흐름 (07 §1 3단계의 계획 부분, PLAN-01 재정렬·게시):
 * 강사 PC: 로그인 → [오늘 수업 · 계획] → 오늘 수업 → 학생 탭 → 보관함에서 블록 2개 추가 → 순서 바꾸기 → 초안 저장(서버 ACK) → 게시
 * 태블릿: 기기 로그인 → 강사가 인 → 첫 블록이 계획 순서대로 열린다 → 강사가 게시 후 미시작 항목을 추가하면 outline에 즉시 반영.
 * 준비물: docker compose + db:seed(오늘 수업·tablet-5). 게시 블록과 fixture 학생은 여기서 만들고 지운다.
 */
const ACADEMY_A = 'a0000000-0000-4000-8000-000000000001';
const PASSWORD = process.env.SEED_PASSWORD ?? 'chakchak-dev-1234';
const TEACHER = { email: 'teacher-a@chakchak.local', password: PASSWORD };
const DEVICE = { loginId: 'tablet-5', password: PASSWORD };
const envPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.env');
if (existsSync(envPath)) process.loadEnvFile(envPath);
const API = (process.env.E2E_BASE_URL ?? 'http://localhost:5173') + '/api/v1';
const H = { 'X-Requested-With': 'chakchak' };

/** 강사 API 클라이언트(쿠키 유지)로 게시된 한 문제 블록을 만든다. 통합 테스트 helpers/content.ts와 같은 절차. */
async function publishedBlocks(req: APIRequestContext, titles: string[]): Promise<string[]> {
  const login = await req.post(`${API}/auth/login`, { headers: H, data: TEACHER });
  expect(login.ok()).toBeTruthy();
  const upload = async (kind: string, mime: string, bytes: Buffer, filename: string) => {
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
  };
  const pdf = buildSamplePdf([{ heading: 'E2E plan', problems: ['1 + 1', '2 + 2'] }]);
  const pdfAssetId = await upload('TEXTBOOK_PDF', 'application/pdf', pdf, 'plan.pdf');
  const tb = await req.post(`${API}/textbooks`, {
    headers: { ...H, 'Idempotency-Key': crypto.randomUUID() },
    data: { title: `E2E 계획 교재 ${Date.now()}`, pdfAssetId, pageCount: 1 },
  });
  expect(tb.ok(), await tb.text()).toBeTruthy();
  const versionId = (await tb.json()).versions[0].id as string;
  const ids: string[] = [];
  for (const title of titles) {
    const cropAssetId = await upload(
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
  return ids;
}

async function prepare(req: APIRequestContext) {
  const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL_MIGRATOR, max: 1 });
  const stamp = Date.now() % 100000;
  const name = `계획학생${stamp}`;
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
    [ACADEMY_A, DEVICE.loginId],
  );
  if (!session.rows[0] || !device.rows[0])
    throw new Error('시드의 오늘 수업과 기기(tablet-5)가 필요합니다 (pnpm db:seed).');
  const sessionId = session.rows[0].id;
  const deviceId = device.rows[0].id;
  const titles = [`계획문제A${stamp}`, `계획문제B${stamp}`, `계획문제C${stamp}`];
  await publishedBlocks(req, titles);
  // 학생을 오늘 수업에 추가 (강사 API)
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
      await c.query(
        `UPDATE unit_executions SET current_attempt_id = NULL WHERE block_execution_id IN
          (SELECT be.id FROM block_executions be JOIN session_students ss ON ss.id = be.session_student_id WHERE ss.student_id = $1)`,
        [studentId],
      );
      await c.query(`DELETE FROM learning_events WHERE student_id = $1`, [studentId]);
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
  return { studentId, name, sessionId, deviceId, titles, cleanup };
}

async function loginTeacher(page: Page) {
  await page.goto('/login');
  await page.getByPlaceholder('이메일').fill(TEACHER.email);
  await page.getByPlaceholder('비밀번호', { exact: true }).fill(TEACHER.password);
  await page.getByRole('button', { name: '로그인', exact: true }).click();
  await expect(page).toHaveURL(/\/teacher\/sessions/);
}

test('강사: 수업 → 학생 계획에 블록 2개·재정렬·저장·게시 → 태블릿에 첫 블록 → 게시 후 항목 추가 즉시 반영', async ({
  page,
  browser,
  request,
}) => {
  const fx = await prepare(request);
  const [A, B, C] = fx.titles as [string, string, string];
  try {
    await loginTeacher(page);
    // 오늘 수업 열기
    const todayPanel = page.locator('.panel', { hasText: '오늘' }).first();
    await todayPanel.getByRole('link', { name: '계획 열기' }).first().click();
    await expect(page).toHaveURL(new RegExp(`/teacher/sessions/${fx.sessionId}`));

    // 학생 탭 선택
    await page.getByRole('tab', { name: new RegExp(fx.name) }).click();
    await expect(page.locator('.plan-editor h2').first()).toContainText(`${fx.name}의 계획`);
    await expect(page.locator('.plan-editor')).toContainText('초안');

    // 보관함 검색 → A, B 추가 (순서 A, B)
    const picker = page.locator('.block-picker');
    await picker.getByPlaceholder('이름·교재 검색').fill(A);
    await picker.locator('li', { hasText: A }).getByRole('button', { name: '추가' }).click();
    await picker.getByPlaceholder('이름·교재 검색').fill(B);
    await picker.locator('li', { hasText: B }).getByRole('button', { name: '추가' }).click();
    const rows = page.locator('.plan-block');
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText(A);
    await expect(rows.nth(1)).toContainText(B);
    await expect(page.locator('.plan-save-state')).toHaveAttribute('data-dirty', 'true');

    // 재정렬 (PLAN-01): B를 위로 → B, A. 예상 시간 입력 → 합계 표시
    await rows
      .nth(1)
      .getByRole('button', { name: `${B} 위로` })
      .click();
    await expect(rows.nth(0)).toContainText(B);
    await expect(rows.nth(1)).toContainText(A);
    await rows.nth(0).locator('input.minutes').fill('20');
    await rows.nth(1).locator('input.minutes').fill('15');
    await expect(page.locator('.blocks-title')).toContainText('예상 35분');
    await page.getByPlaceholder('예: 확인문제 1~3 완료').fill('두 문제 완료');

    // 초안 저장 → 서버 ACK 뒤 '서버 저장됨'
    await page.getByRole('button', { name: '초안 저장' }).click();
    await expect(page.locator('.plan-save-state')).toContainText('서버 저장됨');
    await expect(page.locator('.plan-save-state')).toHaveAttribute('data-dirty', 'false');
    await page.screenshot({ path: 'tests/e2e/.results/m3-plan-draft.png', fullPage: true });

    // 태블릿: 기기 로그인 → 대기. 아직 게시 전이므로 인을 해도 '배정된 문제 없음'
    const tabletCtx = await browser.newContext();
    const tablet = await tabletCtx.newPage();
    await tablet.goto('/login');
    await tablet.getByPlaceholder('기기 아이디 (예: tablet-1)').fill(DEVICE.loginId);
    await tablet.getByPlaceholder('기기 비밀번호').fill(DEVICE.password);
    await tablet.getByRole('button', { name: '이 태블릿 로그인' }).click();
    await expect(tablet.locator('.waiting-panel')).toBeVisible();
    const assign = await request.post(`${API}/devices/${fx.deviceId}/assign`, {
      headers: { ...H, 'Idempotency-Key': crypto.randomUUID() },
      data: { studentId: fx.studentId, sessionId: fx.sessionId },
    });
    expect(assign.ok(), await assign.text()).toBeTruthy();
    await expect(tablet.getByText('아직 배정된 문제가 없습니다')).toBeVisible({ timeout: 15_000 });

    // 게시 → 태블릿에 첫 블록(B)이 1/2로 열린다
    await page.getByRole('button', { name: '계획 게시' }).click();
    await expect(page.locator('.plan-editor')).toContainText('게시됨');
    await expect(page.getByText('계획을 게시했습니다')).toBeVisible();
    await expect(rows.nth(0)).toContainText('시작 전');
    await tablet.getByRole('button', { name: '새로고침' }).click();
    await expect(tablet.locator('.ink-live')).toBeVisible({ timeout: 15_000 });
    await expect(tablet.locator('.learn-bar')).toContainText(B);
    await expect(tablet.locator('.learn-bar')).toContainText('1/2');
    await expect(tablet.locator('.outline li').nth(0)).toContainText(B);
    await expect(tablet.locator('.outline li').nth(1)).toContainText(A);
    await page.screenshot({ path: 'tests/e2e/.results/m3-plan-published.png', fullPage: true });

    // 게시 후 미시작 항목 추가: C를 끝에 붙여 '변경 저장' → 태블릿 outline 3개
    await picker.getByPlaceholder('이름·교재 검색').fill(C);
    await picker.locator('li', { hasText: C }).getByRole('button', { name: '추가' }).click();
    await expect(rows).toHaveCount(3);
    await page.getByRole('button', { name: /변경 저장/ }).click();
    await expect(page.locator('.plan-save-state')).toContainText('서버 저장됨');
    await expect(rows.nth(2)).toContainText('시작 전');
    await tablet.locator('.learn-bar button[title="새로고침"]').click();
    await expect(tablet.locator('.outline li')).toHaveCount(3);
    await expect(tablet.locator('.learn-bar')).toContainText('1/3');

    // 복원: 새로고침 뒤에도 서버 상태 그대로
    await page.reload();
    await expect(page.locator('.plan-editor')).toContainText('게시됨');
    await expect(page.locator('.plan-block')).toHaveCount(3);
    await expect(page.getByPlaceholder('예: 확인문제 1~3 완료')).toHaveValue('두 문제 완료');

    // 아웃 → 대기 화면
    const release = await request.post(`${API}/devices/${fx.deviceId}/release`, {
      headers: { ...H, 'Idempotency-Key': crypto.randomUUID() },
    });
    expect(release.ok()).toBeTruthy();
    await expect(tablet.locator('.waiting-panel')).toBeVisible({ timeout: 15_000 });
    await tabletCtx.close();
  } finally {
    await fx.cleanup();
  }
});
