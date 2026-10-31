import { expect, test, type Locator, type Page, type WebSocketRoute } from '@playwright/test';
import { utimesSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import {
  API,
  assignDevice,
  createFixtureStudent,
  H,
  loginTabletPage,
  loginTeacherApi,
  loginTeacherPage,
  publishedProblemBlocks,
  releaseDevice,
  type FixtureStudent,
} from './helpers.js';

/**
 * M4-4 재연결·서버 재시작 검증 (SYNC-02/04). 강사 PC와 학생 태블릿, 두 브라우저 컨텍스트를 실제로 띄운다.
 *  - SYNC-02: 태블릿이 30초 넘게 끊긴 동안(실시간 차단 + ink HTTP 차단) 쓴 획이 아웃박스에 남고, 복구 뒤 한 번씩만 서버에
 *    저장되어 강사 카드에 나타난다. 반대로 강사 PC가 끊긴 사이 학생이 쓴 획은 재구독 cursor로 따라잡는다.
 *  - SYNC-04: API 프로세스를 재시작(tsx watch가 보는 파일 touch)하면 양쪽이 끊겼다가 다시 붙고, 재시작 중 쓴 획은
 *    서버가 돌아온 뒤 저장되며, 새로고침하면 DB의 ACK된 기록 그대로 복원된다.
 * 준비물: docker compose + db:seed(오늘 수업, tablet-4), `pnpm dev`(API는 tsx watch).
 */
const DEVICE = 'tablet-4';
const PUSH_MS = 6_000;
const OFFLINE_MS = 31_000;
const API_MAIN = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../apps/api/src/main.ts',
);

async function drawStroke(target: Locator, from: [number, number], to: [number, number]) {
  const page = target.page();
  await target.scrollIntoViewIfNeeded();
  const box = (await target.boundingBox())!;
  await page.mouse.move(box.x + box.width * from[0], box.y + box.height * from[1]);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * to[0], box.y + box.height * to[1], { steps: 10 });
  await page.mouse.up();
}

/** 실시간(WS) 경로를 테스트에서 끊을 수 있게 프록시한다 (m2와 같은 방식). */
function realtimeSwitch(ctx: import('@playwright/test').BrowserContext) {
  const live = new Set<WebSocketRoute>();
  let blocked = false;
  const ready = ctx.routeWebSocket('**/api/v1/realtime', (ws) => {
    if (blocked) {
      ws.close({ code: 4000, reason: 'test-offline' });
      return;
    }
    live.add(ws);
    const server = ws.connectToServer();
    ws.onMessage((m) => server.send(m));
    server.onMessage((m) => ws.send(m));
    ws.onClose(() => {
      live.delete(ws);
      server.close();
    });
    server.onClose(() => ws.close());
  });
  return {
    ready,
    cut() {
      blocked = true;
      for (const ws of live) ws.close({ code: 4000, reason: 'test-offline' });
    },
    restore() {
      blocked = false;
    },
  };
}

async function strokeAddCount(studentId: string): Promise<number> {
  const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL_MIGRATOR, max: 1 });
  try {
    const r = await admin.query<{ n: string }>(
      `SELECT count(*) AS n FROM ink_operations o JOIN ink_layers l ON l.id = o.layer_id
        WHERE l.owner_student_id = $1 AND o.operation_type = 'STROKE_ADD'`,
      [studentId],
    );
    return Number(r.rows[0]!.n);
  } finally {
    await admin.end();
  }
}

async function publishDefaultPlan(
  request: Parameters<typeof loginTeacherApi>[0],
  fx: FixtureStudent,
) {
  const { ids } = await publishedProblemBlocks(request, [`재연결문제${Date.now() % 100000}`]);
  const session = await (await request.get(`${API}/sessions/${fx.sessionId}`)).json();
  const planId = session.students.find((s: { studentId: string }) => s.studentId === fx.studentId)
    .plan.id;
  const put = await request.put(`${API}/plans/${planId}`, {
    headers: H,
    data: { expectedRevision: 0, blocks: [{ blockVersionId: ids[0] }] },
  });
  expect(put.ok(), await put.text()).toBeTruthy();
  const pub = await request.post(`${API}/plans/${planId}/publish`, {
    headers: { ...H, 'Idempotency-Key': crypto.randomUUID() },
    data: { expectedRevision: (await put.json()).revision },
  });
  expect(pub.ok(), await pub.text()).toBeTruthy();
}

async function openLive(page: Page, fx: FixtureStudent) {
  await loginTeacherPage(page);
  await page.goto(`/teacher/sessions/${fx.sessionId}/live`);
  await expect(page.locator('[data-rt="OPEN"]').first()).toBeVisible({ timeout: 10_000 });
  return page.locator(`.live-card[data-student="${fx.studentId}"]`);
}

test.describe('M4-4 재연결·서버 재시작', () => {
  test.setTimeout(150_000);

  test('SYNC-02: 태블릿 30초 단절 중 필기 → 복구 후 한 번씩 저장·강사 카드 반영, 강사 단절 중 획은 재구독 cursor로 따라잡기', async ({
    page,
    context,
    browser,
    request,
  }) => {
    await loginTeacherApi(request);
    const fx = await createFixtureStudent(request, DEVICE, '재연결학생');
    const tabletCtx = await browser.newContext();
    try {
      await publishDefaultPlan(request, fx);
      const teacherRt = realtimeSwitch(context);
      await teacherRt.ready;
      const card = await openLive(page, fx);

      const tabletRt = realtimeSwitch(tabletCtx);
      await tabletRt.ready;
      const tablet = await tabletCtx.newPage();
      await loginTabletPage(tablet, DEVICE);
      await assignDevice(request, fx.deviceId, fx.studentId, fx.sessionId);
      const canvas = tablet.locator('.ink-live');
      await expect(canvas).toBeVisible({ timeout: PUSH_MS });
      await expect(tablet.locator('[data-rt="OPEN"]')).toBeVisible({ timeout: 10_000 });
      await drawStroke(canvas, [0.1, 0.2], [0.2, 0.6]);
      await expect(tablet.locator('.save-status')).toHaveAttribute('data-state', 'SERVER_SAVED');
      await expect(card.locator('.live-ink')).toHaveAttribute('data-strokes', '1', {
        timeout: PUSH_MS,
      });

      // 1) 태블릿 단절: 실시간 끊고 ink HTTP도 실패시킨다. 30초 넘게 세 획을 쓴다
      await tabletCtx.route('**/api/v1/ink/**/operations', (r) => r.abort('connectionfailed'));
      tabletRt.cut();
      await expect(tablet.locator('[data-rt="OPEN"]')).toHaveCount(0, { timeout: PUSH_MS });
      // 기기 presence는 ‘실시간 연결 또는 60초 내 접속’이라 30초 단절로는 ‘끊김’으로 바뀌지 않는다 (M4-1 규칙)
      const t0 = Date.now();
      await drawStroke(canvas, [0.3, 0.2], [0.4, 0.6]);
      await expect(tablet.locator('.save-status')).toHaveAttribute(
        'data-state',
        /OFFLINE|LOCAL_ONLY|SYNCING/,
      );
      await tablet.waitForTimeout(OFFLINE_MS / 3);
      await drawStroke(canvas, [0.5, 0.2], [0.6, 0.6]);
      await tablet.waitForTimeout(OFFLINE_MS / 3);
      await drawStroke(canvas, [0.7, 0.2], [0.8, 0.6]);
      await tablet.waitForTimeout(Math.max(0, OFFLINE_MS - (Date.now() - t0)));
      await expect(tablet.locator('.save-status')).toHaveAttribute('data-state', 'OFFLINE');
      await expect(tablet.locator('.save-status')).toHaveAttribute('title', '미전송 3');
      await expect(card.locator('.live-ink')).toHaveAttribute('data-strokes', '1');
      expect(await strokeAddCount(fx.studentId)).toBe(1);

      // 2) 복구: 아웃박스가 한 번씩만 저장되고(중복·유실 없음) 강사 카드에 4획
      await tabletCtx.unroute('**/api/v1/ink/**/operations');
      tabletRt.restore();
      await expect(tablet.locator('.save-status')).toHaveAttribute('data-state', 'SERVER_SAVED', {
        timeout: 25_000,
      });
      await expect(tablet.locator('[data-rt="OPEN"]')).toBeVisible({ timeout: 20_000 });
      await expect(card.locator('.live-ink')).toHaveAttribute('data-strokes', '4', {
        timeout: 20_000,
      });
      await expect(card).toContainText('온라인', { timeout: PUSH_MS });
      expect(await strokeAddCount(fx.studentId)).toBe(4);
      await page.screenshot({
        path: 'tests/e2e/.results/m4-reconnect-after-offline.png',
        fullPage: true,
      });

      // 3) 강사 PC 단절 중 학생이 2획 → 카드는 그대로 → 재연결되면 재구독 cursor 차이로 snapshot을 다시 읽어 6획
      teacherRt.cut();
      await expect(page.locator('[data-rt="OPEN"]')).toHaveCount(0, { timeout: PUSH_MS });
      await drawStroke(canvas, [0.1, 0.7], [0.3, 0.9]);
      await drawStroke(canvas, [0.5, 0.7], [0.7, 0.9]);
      await expect(tablet.locator('.save-status')).toHaveAttribute('data-state', 'SERVER_SAVED');
      await page.waitForTimeout(1500);
      await expect(card.locator('.live-ink')).toHaveAttribute('data-strokes', '4');
      teacherRt.restore();
      await expect(page.locator('[data-rt="OPEN"]').first()).toBeVisible({ timeout: 20_000 });
      await expect(card.locator('.live-ink')).toHaveAttribute('data-strokes', '6', {
        timeout: PUSH_MS,
      });
      expect(await strokeAddCount(fx.studentId)).toBe(6);

      await releaseDevice(request, fx.deviceId);
      await expect(tablet.locator('.waiting-panel')).toBeVisible({ timeout: PUSH_MS });
    } finally {
      await tabletCtx.close();
      await fx.cleanup();
    }
  });

  test('SYNC-04: API 재시작 → 양쪽 끊김·재연결, 재시작 중 쓴 획은 서버 복귀 뒤 저장, 새로고침 시 DB 기준 복원', async ({
    page,
    browser,
    request,
  }) => {
    await loginTeacherApi(request);
    const fx = await createFixtureStudent(request, DEVICE, '재시작학생');
    const tabletCtx = await browser.newContext();
    try {
      await publishDefaultPlan(request, fx);
      const card = await openLive(page, fx);
      const tablet = await tabletCtx.newPage();
      await loginTabletPage(tablet, DEVICE);
      await assignDevice(request, fx.deviceId, fx.studentId, fx.sessionId);
      const canvas = tablet.locator('.ink-live');
      await expect(canvas).toBeVisible({ timeout: PUSH_MS });
      await expect(tablet.locator('[data-rt="OPEN"]')).toBeVisible({ timeout: 10_000 });
      await drawStroke(canvas, [0.1, 0.2], [0.2, 0.6]);
      await expect(tablet.locator('.save-status')).toHaveAttribute('data-state', 'SERVER_SAVED');
      await expect(card.locator('.live-ink')).toHaveAttribute('data-strokes', '1', {
        timeout: PUSH_MS,
      });

      // API 재시작: tsx watch가 main.ts의 mtime 변경을 보고 프로세스를 다시 띄운다. 서버는 종료하며 연결을 1001로 닫는다
      const now = new Date();
      utimesSync(API_MAIN, now, now);
      await expect(tablet.locator('[data-rt="OPEN"]')).toHaveCount(0, { timeout: 10_000 });
      await expect(page.locator('[data-rt="OPEN"]')).toHaveCount(0, { timeout: 10_000 });
      // 끊긴 직후 두 획: 서버가 아직 없으면 아웃박스에 남았다가(프록시 502 → 재시도) 돌아오면 저장된다
      await drawStroke(canvas, [0.3, 0.2], [0.4, 0.6]);
      await drawStroke(canvas, [0.5, 0.2], [0.6, 0.6]);
      await expect(tablet.locator('[data-rt="OPEN"]')).toBeVisible({ timeout: 20_000 });
      await expect(page.locator('[data-rt="OPEN"]').first()).toBeVisible({ timeout: 20_000 });
      await expect(tablet.locator('.save-status')).toHaveAttribute('data-state', 'SERVER_SAVED', {
        timeout: 20_000,
      });
      await expect(card.locator('.live-ink')).toHaveAttribute('data-strokes', '3', {
        timeout: 20_000,
      });
      expect(await strokeAddCount(fx.studentId)).toBe(3);

      // DB 기준 복원: 새로고침한 태블릿·강사 화면 모두 3획
      await tablet.reload();
      await expect(canvas).toBeVisible({ timeout: 10_000 });
      await expect(tablet.locator('.save-status')).toHaveAttribute('data-state', 'SERVER_SAVED');
      await tablet.getByRole('button', { name: '다 풀었어요' }).isEnabled();
      await page.reload();
      await expect(
        page.locator(`.live-card[data-student="${fx.studentId}"] .live-ink`),
      ).toHaveAttribute('data-strokes', '3', { timeout: 15_000 });
      await page.screenshot({ path: 'tests/e2e/.results/m4-restart.png', fullPage: true });

      await releaseDevice(request, fx.deviceId);
      await expect(tablet.locator('.waiting-panel')).toBeVisible({ timeout: PUSH_MS });
    } finally {
      await tabletCtx.close();
      await fx.cleanup();
    }
  });
});
