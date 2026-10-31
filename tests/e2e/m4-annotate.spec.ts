import { expect, test, type Locator } from '@playwright/test';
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
} from './helpers.js';

/**
 * M4-3 종단 흐름 (INK-02/06, 03 §8):
 * 강사 PC 라이브에서 학생을 선택해 확대 화면의 교사 레이어로 첨삭하면 학생 태블릿에 ‘선생님 첨삭’으로 즉시 보이고,
 * 학생 지우개는 자기 획만 지운다. 같은 강사가 두 번째 기기(태블릿 첨삭 화면)를 열면 PC의 선택이 ‘PC에서 선택’으로
 * 안내되고, 같은 첨삭 레이어는 다른 기기가 작성 중이라 읽기 전용이며, ‘이 기기에서 이어 쓰기’로 인계받은 뒤에만 쓴다.
 * 인계되면 PC 쪽이 읽기 전용으로 바뀐다. 준비물: docker compose + db:seed(오늘 수업, tablet-2).
 */
const DEVICE = 'tablet-2';
const PUSH_MS = 6_000;

async function drawStroke(target: Locator, from: [number, number], to: [number, number]) {
  const page = target.page();
  await target.scrollIntoViewIfNeeded();
  const box = (await target.boundingBox())!;
  await page.mouse.move(box.x + box.width * from[0], box.y + box.height * from[1]);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * to[0], box.y + box.height * to[1], { steps: 12 });
  await page.mouse.up();
}

async function publishPlan(
  request: Parameters<typeof loginTeacherApi>[0],
  sessionId: string,
  studentId: string,
  blockId: string,
) {
  const session = await (await request.get(`${API}/sessions/${sessionId}`)).json();
  const planId = session.students.find((s: { studentId: string }) => s.studentId === studentId).plan
    .id;
  const put = await request.put(`${API}/plans/${planId}`, {
    headers: H,
    data: { expectedRevision: 0, blocks: [{ blockVersionId: blockId }] },
  });
  expect(put.ok(), await put.text()).toBeTruthy();
  const pub = await request.post(`${API}/plans/${planId}/publish`, {
    headers: { ...H, 'Idempotency-Key': crypto.randomUUID() },
    data: { expectedRevision: (await put.json()).revision },
  });
  expect(pub.ok(), await pub.text()).toBeTruthy();
}

test('첨삭: PC 교사 레이어 → 학생 태블릿 즉시 표시, 학생 지우개는 자기 획만 → 두 번째 교사 기기: PC 선택 안내, lease 읽기 전용 → 인계 후 쓰기, PC는 읽기 전용', async ({
  page,
  browser,
  request,
}) => {
  await loginTeacherApi(request);
  const fx = await createFixtureStudent(request, DEVICE, '첨삭학생');
  const stamp = Date.now() % 100000;
  const { ids } = await publishedProblemBlocks(request, [`첨삭문제${stamp}`]);
  let tabletCtx: Awaited<ReturnType<typeof browser.newContext>> | null = null;
  let teacherTabCtx: Awaited<ReturnType<typeof browser.newContext>> | null = null;
  try {
    await publishPlan(request, fx.sessionId, fx.studentId, ids[0]!);

    // 강사 PC 라이브
    await loginTeacherPage(page);
    await page.goto(`/teacher/sessions/${fx.sessionId}/live`);
    await expect(page.locator('[data-rt="OPEN"]').first()).toBeVisible({ timeout: 10_000 });
    const card = page.locator(`.live-card[data-student="${fx.studentId}"]`);

    // 학생 태블릿 인 → 학생이 한 획
    tabletCtx = await browser.newContext();
    const tablet = await tabletCtx.newPage();
    await loginTabletPage(tablet, DEVICE);
    await assignDevice(request, fx.deviceId, fx.studentId, fx.sessionId);
    await expect(tablet.locator('.ink-live')).toBeVisible({ timeout: PUSH_MS });
    await drawStroke(tablet.locator('.ink-live'), [0.1, 0.3], [0.3, 0.7]);
    await expect(tablet.locator('.save-status')).toHaveAttribute('data-state', 'SERVER_SAVED');
    await expect(card.locator('.live-ink')).toHaveAttribute('data-strokes', '1', {
      timeout: PUSH_MS,
    });

    // PC: 학생 선택 → 확대 화면의 교사 레이어로 첨삭 → 태블릿에 ‘선생님 첨삭 1’
    await card.locator('.name').click();
    const focus = page.locator('.live-focus');
    await expect(focus.locator('.teacher-ink .ink-live')).toBeVisible({ timeout: 10_000 });
    await expect(focus.locator('.teacher-ink')).not.toHaveAttribute('data-layer', '');
    await drawStroke(focus.locator('.teacher-ink .ink-live'), [0.6, 0.3], [0.8, 0.7]);
    await expect(focus.locator('.teacher-ink')).toHaveAttribute('data-teacher-strokes', '1');
    await expect(focus.locator('.teacher-ink .save-status')).toHaveAttribute(
      'data-state',
      'SERVER_SAVED',
      { timeout: PUSH_MS },
    );
    await expect(tablet.locator('[data-teacher-strokes]')).toHaveAttribute(
      'data-teacher-strokes',
      '1',
      { timeout: PUSH_MS },
    );
    await expect(card.locator('.live-ink')).toHaveAttribute('data-strokes', '2', {
      timeout: PUSH_MS,
    });
    await page.screenshot({ path: 'tests/e2e/.results/m4-annotate-pc.png', fullPage: true });
    await tablet.screenshot({ path: 'tests/e2e/.results/m4-annotate-tablet.png', fullPage: true });

    // INK-02: 학생 지우개로 화면을 가로질러도 교사 획은 남고 학생 획만 지워진다
    await tablet.getByRole('button', { name: '지우개' }).click();
    await drawStroke(tablet.locator('.ink-live'), [0.05, 0.5], [0.95, 0.5]);
    await expect(tablet.locator('.save-status')).toHaveAttribute('data-state', 'SERVER_SAVED', {
      timeout: PUSH_MS,
    });
    await expect(tablet.locator('[data-teacher-strokes]')).toHaveAttribute(
      'data-teacher-strokes',
      '1',
    );
    await expect(card.locator('.live-ink')).toHaveAttribute('data-strokes', '1', {
      timeout: PUSH_MS,
    });
    await expect(focus.locator('.teacher-ink')).toHaveAttribute('data-teacher-strokes', '1');
    await tablet.getByRole('button', { name: '펜', exact: true }).click();

    // 두 번째 교사 기기(태블릿 첨삭 화면, 새 로그인 = 새 세션): PC 선택 안내 → 열기
    teacherTabCtx = await browser.newContext({ viewport: { width: 1024, height: 768 } });
    const tt = await teacherTabCtx.newPage();
    await loginTeacherPage(tt);
    await tt.goto(`/teacher/sessions/${fx.sessionId}/annotate`);
    await expect(tt.locator('[data-rt="OPEN"]')).toBeVisible({ timeout: 10_000 });
    const focusBar = tt.locator(`.focus-bar[data-focus="${fx.studentId}"]`);
    await expect(focusBar).toBeVisible({ timeout: PUSH_MS });
    await expect(focusBar).toContainText(fx.name);
    await focusBar.getByRole('button', { name: '열기' }).click();
    await expect(tt.locator(`.annotate-main[data-student="${fx.studentId}"]`)).toBeVisible();
    await expect(tt.locator('.teacher-ink .ink-live')).toBeVisible({ timeout: 10_000 });

    // INK-06: PC가 쓰던 레이어라 읽기 전용 → 인계 → 쓰기 → 학생에게 첨삭 2개, PC는 읽기 전용
    const lease = tt.locator('.lease-bar[data-lease="blocked"]');
    await expect(lease).toBeVisible();
    await expect(lease).toContainText('작성 중');
    await expect(tt.locator('.teacher-ink .ink-live')).toHaveAttribute('data-tool', 'none');
    await lease.getByRole('button', { name: '이 기기에서 이어 쓰기' }).click();
    await expect(lease).toBeHidden();
    await expect(tt.locator('.teacher-ink .ink-live')).toHaveAttribute('data-tool', 'PEN');
    await drawStroke(tt.locator('.teacher-ink .ink-live'), [0.2, 0.8], [0.8, 0.8]);
    await expect(tt.locator('.teacher-ink .save-status')).toHaveAttribute(
      'data-state',
      'SERVER_SAVED',
      { timeout: PUSH_MS },
    );
    await expect(tt.locator('.teacher-ink')).toHaveAttribute('data-teacher-strokes', '2');
    await expect(tablet.locator('[data-teacher-strokes]')).toHaveAttribute(
      'data-teacher-strokes',
      '2',
      { timeout: PUSH_MS },
    );
    const pcLease = focus.locator('.lease-bar[data-lease="blocked"]');
    await expect(pcLease).toBeVisible({ timeout: PUSH_MS });
    await expect(pcLease).toContainText('인계되어');
    await expect(focus.locator('.teacher-ink .ink-live')).toHaveAttribute('data-tool', 'none');
    await expect(focus.locator('.teacher-ink')).toHaveAttribute('data-teacher-strokes', '2', {
      timeout: PUSH_MS,
    });
    await tt.screenshot({
      path: 'tests/e2e/.results/m4-annotate-teacher-tablet.png',
      fullPage: true,
    });

    await releaseDevice(request, fx.deviceId);
    await expect(tablet.locator('.waiting-panel')).toBeVisible({ timeout: PUSH_MS });
  } finally {
    await teacherTabCtx?.close();
    await tabletCtx?.close();
    await fx.cleanup();
  }
});
