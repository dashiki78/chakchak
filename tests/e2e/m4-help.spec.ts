import { expect, test, type Page } from '@playwright/test';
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
 * M4-2 종단 흐름 (HELP-01, 02 §6, 03 §7·§8):
 * 태블릿에서 ‘✋ 선생님’ 한 번 → 강사 라이브 대기열에 질문(라벨 자동) → ‘읽음’·‘5분 뒤 약속’이 태블릿 바에 반영 →
 * ‘지도 시작’ → 태블릿 ‘선생님이 함께 보는 중’ → ‘지도 끝 · 해결’ → 태블릿 버튼 복귀. 중복 클릭은 요청 1개.
 * 준비물: docker compose + db:seed(오늘 수업, tablet-1).
 */
const DEVICE = 'tablet-1';
const PUSH_MS = 6_000;

async function drawStroke(page: Page, from: [number, number], to: [number, number]) {
  const box = (await page.locator('.ink-live').boundingBox())!;
  await page.mouse.move(box.x + box.width * from[0], box.y + box.height * from[1]);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * to[0], box.y + box.height * to[1], { steps: 8 });
  await page.mouse.up();
}

test('도움 요청: ✋ 한 번 → 대기열 → 읽음·약속 → 지도 시작 → 해결이 태블릿·강사 화면에 즉시 반영', async ({
  page,
  browser,
  request,
}) => {
  await loginTeacherApi(request);
  const fx = await createFixtureStudent(request, DEVICE, '질문학생');
  const stamp = Date.now() % 100000;
  const { ids } = await publishedProblemBlocks(request, [`질문문제${stamp}`]);
  try {
    const session = await (await request.get(`${API}/sessions/${fx.sessionId}`)).json();
    const planId = session.students.find((s: { studentId: string }) => s.studentId === fx.studentId)
      .plan.id;
    const put = await request.put(`${API}/plans/${planId}`, {
      headers: H,
      data: {
        expectedRevision: 0,
        blocks: [
          {
            blockVersionId: ids[0],
            policy: { progression: 'SELF_PROCEED', wrong: 'ALLOW_REVISE', teacherCheck: 'NONE' },
          },
        ],
      },
    });
    expect(put.ok(), await put.text()).toBeTruthy();
    const pub = await request.post(`${API}/plans/${planId}/publish`, {
      headers: { ...H, 'Idempotency-Key': crypto.randomUUID() },
      data: { expectedRevision: (await put.json()).revision },
    });
    expect(pub.ok(), await pub.text()).toBeTruthy();

    await loginTeacherPage(page);
    await page.goto(`/teacher/sessions/${fx.sessionId}/live`);
    await expect(page.locator('[data-rt="OPEN"]').first()).toBeVisible({ timeout: 10_000 });
    const card = page.locator(`.live-card[data-student="${fx.studentId}"]`);

    const tabletCtx = await browser.newContext();
    const tablet = await tabletCtx.newPage();
    await loginTabletPage(tablet, DEVICE);
    await assignDevice(request, fx.deviceId, fx.studentId, fx.sessionId);
    await expect(tablet.locator('.ink-live')).toBeVisible({ timeout: PUSH_MS });
    await drawStroke(tablet, [0.1, 0.3], [0.3, 0.7]);
    await expect(tablet.locator('.save-status')).toHaveAttribute('data-state', 'SERVER_SAVED');

    // 1. 한 번 누르기 → 태블릿 바 + 강사 대기열 (라벨 자동)
    await tablet.getByRole('button', { name: '✋ 선생님' }).click();
    await expect(tablet.locator('.help-bar[data-help="OPEN"]')).toContainText(
      '선생님께 요청했어요',
    );
    const queue = page.locator('.help-queue');
    await expect(queue).toBeVisible({ timeout: PUSH_MS });
    await expect(queue).toContainText(fx.name);
    await expect(queue).toContainText(`질문문제${stamp} · 문제 · 풀이 중`);
    await expect(queue).toContainText('대기');
    await expect(card).toContainText('✋ 질문', { timeout: PUSH_MS });
    // 같은 단위에서 다시 눌러도 요청은 1개 (버튼은 바로 바뀌어 있으므로 API로 확인)
    const dup = await tablet.evaluate(async () => {
      const r = await fetch('/api/v1/help-requests', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'chakchak' },
        body: '{}',
      });
      return r.status;
    });
    expect(dup).toBe(200);
    await expect(queue.locator('.help-item')).toHaveCount(1);

    // 2. 읽음 → 5분 뒤 약속 → 태블릿 바에 반영
    await queue.getByRole('button', { name: '읽음' }).click();
    await expect(tablet.locator('.help-bar[data-help="ACKNOWLEDGED"]')).toContainText(
      '선생님이 확인했어요',
      { timeout: PUSH_MS },
    );
    await queue.getByRole('button', { name: '5분 뒤 약속' }).click();
    await expect(tablet.locator('.help-bar')).toContainText('오실 거예요', { timeout: PUSH_MS });
    await expect(queue).toContainText('약속');
    await page.screenshot({ path: 'tests/e2e/.results/m4-help-queue.png', fullPage: true });

    // 3. 지도 시작 → 태블릿 '함께 보는 중', 강사 상단 '지도 중'
    await queue.getByRole('button', { name: '지도 시작' }).click();
    await expect(page.locator('.serving-bar')).toContainText(`지도 중: ${fx.name}`, {
      timeout: PUSH_MS,
    });
    await expect(tablet.locator('.help-bar[data-help="IN_SERVICE"]')).toContainText(
      '선생님이 함께 보는 중',
      { timeout: PUSH_MS },
    );
    await expect(card).toContainText('지도 중');
    await tablet.screenshot({ path: 'tests/e2e/.results/m4-help-student.png', fullPage: true });

    // 4. 지도 끝 · 해결 → 요청 사라짐, 태블릿 버튼 복귀, 카드에 오늘 지도 시간
    await page.locator('.serving-bar').getByRole('button', { name: '지도 끝 · 해결' }).click();
    await expect(page.locator('.serving-bar')).toHaveCount(0, { timeout: PUSH_MS });
    await expect(queue).toHaveCount(0);
    await expect(tablet.getByRole('button', { name: '✋ 선생님' })).toBeVisible({
      timeout: PUSH_MS,
    });
    await expect(card).toContainText('오늘 지도');

    await releaseDevice(request, fx.deviceId);
    await expect(tablet.locator('.waiting-panel')).toBeVisible({ timeout: PUSH_MS });
    await tabletCtx.close();
  } finally {
    await fx.cleanup();
  }
});
