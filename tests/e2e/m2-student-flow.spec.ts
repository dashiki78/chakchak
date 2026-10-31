import {
  expect,
  test,
  type APIRequestContext,
  type Page,
  type WebSocketRoute,
} from '@playwright/test';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { assignBlockVersion } from '../../apps/api/src/db/assign.js';
import { API, H, loginTeacherApi } from './helpers.js';

/**
 * M2 종단 흐름 (07 §1 4·8단계의 학생 부분, ADR-006 기기 모델):
 * 태블릿 기기 로그인(대기) → 강사가 학생 인(여기서는 DB로) → 수업 화면 자동 전환 → 문제 위 필기 → 서버 저장 →
 * 서버 불통 중 필기 → 새로고침 후 IndexedDB 아웃박스에서 복원·재전송(INK-05) → 다 풀었어요 → 정답 보기 →
 * 틀렸어요(이어서) → 다시 풀기 → 맞았어요 → 완료 → 강사가 아웃 → 대기 화면.
 * 준비물: docker compose + db:seed(학원 A에 게시된 한 문제 블록 1개 이상, 기기 tablet-6). fixture 학생은 직접 만들고 지운다.
 */
const ACADEMY_A = 'a0000000-0000-4000-8000-000000000001';
const DEVICE_LOGIN = {
  loginId: 'tablet-6',
  password: process.env.SEED_PASSWORD ?? 'chakchak-dev-1234',
};
const envPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.env');
if (existsSync(envPath)) process.loadEnvFile(envPath);

async function prepareStudent(request: APIRequestContext) {
  const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL_MIGRATOR, max: 1 });
  const name = `E2E학생${Date.now() % 100000}`;
  const student = await admin.query<{ id: string }>(
    `INSERT INTO students (academy_id, display_name, grade) VALUES ($1, $2, '중1') RETURNING id`,
    [ACADEMY_A, name],
  );
  const studentId = student.rows[0]!.id;
  const session = await admin.query<{ id: string }>(
    `SELECT id FROM lesson_sessions WHERE academy_id = $1 AND status <> 'ENDED' ORDER BY local_date DESC LIMIT 1`,
    [ACADEMY_A],
  );
  const bv = await admin.query<{ id: string }>(
    `SELECT bv.id FROM block_versions bv JOIN block_templates bt ON bt.id = bv.template_id
      WHERE bv.academy_id = $1 AND bv.status = 'PUBLISHED' AND bt.kind = 'SINGLE_PROBLEM'
        AND EXISTS (SELECT 1 FROM block_units u JOIN answer_keys ak ON ak.unit_id = u.id WHERE u.block_version_id = bv.id AND ak.status = 'FIXED')
      ORDER BY bv.published_at DESC LIMIT 1`,
    [ACADEMY_A],
  );
  const device = await admin.query<{ id: string }>(
    `SELECT id FROM devices WHERE academy_id = $1 AND login_id = $2`,
    [ACADEMY_A, DEVICE_LOGIN.loginId],
  );
  if (!session.rows[0] || !bv.rows[0] || !device.rows[0])
    throw new Error(
      '시드 수업·기기(tablet-6)와 게시된 블록이 필요합니다 (pnpm db:seed, 강사 게시).',
    );
  const deviceId = device.rows[0].id;
  await assignBlockVersion(admin, {
    academyId: ACADEMY_A,
    sessionId: session.rows[0].id,
    studentId,
    blockVersionId: bv.rows[0].id,
  });
  const assignIn = async () => {
    const r = await request.post(`${API}/devices/${deviceId}/assign`, {
      headers: { ...H, 'Idempotency-Key': crypto.randomUUID() },
      data: { studentId, sessionId: session.rows[0]!.id },
    });
    if (!r.ok()) throw new Error(`assign failed: ${await r.text()}`);
  };
  const assignOut = async () => {
    const r = await request.post(`${API}/devices/${deviceId}/release`, {
      headers: { ...H, 'Idempotency-Key': crypto.randomUUID() },
    });
    if (!r.ok()) throw new Error(`release failed: ${await r.text()}`);
  };
  const cleanup = async () => {
    const c = await admin.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        `UPDATE unit_executions SET current_attempt_id = NULL WHERE academy_id = $1 AND block_execution_id IN
        (SELECT be.id FROM block_executions be JOIN session_students ss ON ss.id = be.session_student_id WHERE ss.student_id = $2)`,
        [ACADEMY_A, studentId],
      );
      await c.query(`DELETE FROM learning_events WHERE academy_id = $1 AND student_id = $2`, [
        ACADEMY_A,
        studentId,
      ]);
      await c.query(`DELETE FROM command_receipts WHERE academy_id = $1 AND actor_id = $2`, [
        ACADEMY_A,
        studentId,
      ]);
      await c.query(`DELETE FROM device_assignments WHERE student_id = $1`, [studentId]);
      await c.query(`DELETE FROM problem_exposures WHERE student_id = $1`, [studentId]);
      await c.query(`DELETE FROM problem_reservations WHERE student_id = $1`, [studentId]);
      await c.query(`DELETE FROM teaching_interventions WHERE student_id = $1`, [studentId]);
      await c.query(`DELETE FROM help_requests WHERE student_id = $1`, [studentId]);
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
      const docs = await c.query<{ document_id: string }>(
        `SELECT DISTINCT document_id FROM ink_layers WHERE owner_student_id = $1`,
        [studentId],
      );
      const docIds = docs.rows.map((r) => r.document_id);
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
  return { studentId, name, assignIn, assignOut, cleanup };
}

async function drawStroke(page: Page, from: [number, number], to: [number, number]) {
  const box = (await page.locator('.ink-live').boundingBox())!;
  await page.mouse.move(box.x + box.width * from[0], box.y + box.height * from[1]);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * to[0], box.y + box.height * to[1], { steps: 10 });
  await page.mouse.up();
}

test('태블릿: 기기 로그인(대기) → 학생 인 → 필기·불통 복구 → 다 풀었어요 → 자가채점 → 재풀이 → 완료 → 아웃', async ({
  page,
  context,
  request,
}) => {
  await loginTeacherApi(request);
  const fx = await prepareStudent(request);
  // 실시간(WS) 경로를 테스트에서 끊을 수 있게 프록시한다. blocked면 연결을 바로 닫아 HTTP 경로만 남긴다.
  const liveSockets = new Set<WebSocketRoute>();
  let wsBlocked = false;
  await context.routeWebSocket('**/api/v1/realtime', (ws) => {
    if (wsBlocked) {
      ws.close({ code: 4000, reason: 'test-offline' });
      return;
    }
    liveSockets.add(ws);
    const server = ws.connectToServer();
    ws.onMessage((m) => server.send(m));
    server.onMessage((m) => ws.send(m));
    ws.onClose(() => {
      liveSockets.delete(ws);
      server.close();
    });
    server.onClose(() => ws.close());
  });
  const cutRealtime = () => {
    wsBlocked = true;
    for (const ws of liveSockets) ws.close({ code: 4000, reason: 'test-offline' });
  };
  try {
    // 0. 기기 로그인 → 대기 화면
    await page.goto('/login');
    await page.getByPlaceholder('기기 아이디 (예: tablet-1)').fill(DEVICE_LOGIN.loginId);
    await page.getByPlaceholder('기기 비밀번호').fill(DEVICE_LOGIN.password);
    await page.getByRole('button', { name: '이 태블릿 로그인' }).click();
    await expect(page).toHaveURL(/\/learn/);
    await expect(page.locator('.waiting-panel')).toContainText(
      '선생님이 이 태블릿에 학생을 지정하면',
    );

    // 강사가 학생 인 → 태블릿이 몇 초 안에 학생 화면으로 바뀐다
    await fx.assignIn();
    await expect(page.locator('.ink-live')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.student-shell .topbar')).toContainText(fx.name);
    await expect(page.locator('.learn-bar')).toContainText('시작 전');

    // 1. 필기 2획 → 서버 저장됨, 상태 풀이 중
    await drawStroke(page, [0.1, 0.3], [0.2, 0.8]);
    await drawStroke(page, [0.2, 0.3], [0.1, 0.8]);
    await expect(page.locator('.save-status')).toHaveAttribute('data-state', 'SERVER_SAVED');
    await page.locator('.learn-bar button[title="새로고침"]').click();
    await expect(page.locator('.learn-bar')).toContainText('풀이 중');

    // 2. INK-05: 서버가 op를 받지 못하는 동안(HTTP 차단 + 실시간 끊김) 필기 → 새로고침 → 아웃박스에서 복원·재전송
    await context.route('**/api/v1/ink/**/operations', (r) => r.abort('connectionfailed'));
    cutRealtime();
    await expect(page.locator('[data-rt="OPEN"]')).toHaveCount(0);
    await drawStroke(page, [0.3, 0.3], [0.4, 0.8]);
    await expect(page.locator('.save-status')).toHaveAttribute(
      'data-state',
      /OFFLINE|LOCAL_ONLY|SYNCING/,
    );
    await expect(page.getByRole('button', { name: '다 풀었어요' })).toBeDisabled();
    await page.reload();
    await expect(page.locator('.ink-live')).toBeVisible();
    await expect(page.locator('.learn-bar')).toContainText('다시 보내는 중');
    await context.unroute('**/api/v1/ink/**/operations');
    wsBlocked = false;
    await expect(page.locator('.save-status')).toHaveAttribute('data-state', 'SERVER_SAVED', {
      timeout: 20_000,
    });
    await expect(page.locator('.learn-bar')).not.toContainText('다시 보내는 중');
    const snapshotOps = await page.evaluate(async () => {
      const a = await fetch('/api/v1/me/current-activity', { credentials: 'include' }).then((r) =>
        r.json(),
      );
      const s = await fetch(`/api/v1/ink/${a.activity.unit.attempt.inkDocumentId}/snapshot`, {
        credentials: 'include',
      }).then((r) => r.json());
      return s.operations.length;
    });
    expect(snapshotOps).toBe(3);

    // 3. 다 풀었어요 → 자가채점 패널·정답 겹침 → 틀렸어요(이어서 고치기) → 2번째 시도
    await page.getByRole('button', { name: '다 풀었어요' }).click();
    await expect(page.locator('.learn-bar')).toContainText('자가채점');
    await expect(page.getByRole('button', { name: '정답 숨기기' })).toBeVisible();
    await expect(page.locator('.learn-tools')).toHaveCount(0);
    await page.getByRole('button', { name: '틀렸어요' }).click();
    await page.getByRole('button', { name: '이어서 고치기' }).click();
    await expect(page.locator('.learn-bar')).toContainText('수정 중');
    await expect(page.locator('.learn-bar')).toContainText('2번째 시도');
    await expect(page.locator('.learn-tools')).toBeVisible();
    await drawStroke(page, [0.6, 0.3], [0.7, 0.8]);
    await expect(page.locator('.save-status')).toHaveAttribute('data-state', 'SERVER_SAVED');

    // 4. 다시 완료 → 맞았어요 → 오늘 활동 완료
    await page.getByRole('button', { name: '다 풀었어요' }).click();
    await page.getByRole('button', { name: '맞았어요' }).click();
    await expect(page.getByText('모두 마쳤어요')).toBeVisible();

    // 5. 강사가 아웃 → 태블릿은 대기 화면으로
    await fx.assignOut();
    await expect(page.locator('.waiting-panel')).toBeVisible({ timeout: 15_000 });
  } finally {
    await fx.cleanup();
  }
});
