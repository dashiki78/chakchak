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
 * M4-1 종단 흐름 (SYNC-01, 03 §8, AUTH-03):
 * 강사 PC 라이브 화면과 태블릿을 동시에 열고, 강사가 인(API)하면 태블릿이 폴링 없이 바로 수업 화면으로 바뀌고,
 * 태블릿의 작성 중 획이 강사 카드에 실시간으로 반영되고, 학생의 자가채점(강사 확인 정책)이 '확인 요청'으로 나타나며,
 * 강사가 '통과'를 누르면 태블릿이 바로 다음 상태로 넘어간다. 아웃하면 태블릿 연결이 끊기고 대기 화면으로 돌아간다.
 * 준비물: docker compose + db:seed(오늘 수업, tablet-2).
 */
const DEVICE = 'tablet-2';
const PUSH_MS = 6_000; // 폴링 주기(15초)보다 짧아야 실시간 전달이 증명된다

async function drawStroke(page: Page, from: [number, number], to: [number, number]) {
  const box = (await page.locator('.ink-live').boundingBox())!;
  await page.mouse.move(box.x + box.width * from[0], box.y + box.height * from[1]);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * to[0], box.y + box.height * to[1], { steps: 10 });
  await page.mouse.up();
}

test('실시간: 인 즉시 전환 → 작성 중 획이 강사 카드에 → 확인 요청 → 강사 통과가 태블릿에 즉시 → 아웃', async ({
  page,
  browser,
  request,
}) => {
  await loginTeacherApi(request);
  const fx = await createFixtureStudent(request, DEVICE, '라이브학생');
  const stamp = Date.now() % 100000;
  const { ids } = await publishedProblemBlocks(request, [`라이브문제${stamp}`]);
  try {
    // 계획: 강사 확인 정책(ALWAYS)으로 게시 (API)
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
            policy: { progression: 'SELF_PROCEED', wrong: 'ALLOW_REVISE', teacherCheck: 'ALWAYS' },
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

    // 강사 라이브 화면
    await loginTeacherPage(page);
    await page.goto(`/teacher/sessions/${fx.sessionId}/live`);
    await expect(page.locator('h1')).toContainText('강사 라이브');
    await expect(page.locator('[data-rt="OPEN"]').first()).toBeVisible({ timeout: 10_000 });
    const card = page.locator(`.live-card[data-student="${fx.studentId}"]`);
    await expect(card).toContainText('태블릿 없음');

    // 태블릿: 기기 로그인(대기) → 강사가 인 → 폴링 주기보다 빨리 수업 화면으로
    const tabletCtx = await browser.newContext();
    const tablet = await tabletCtx.newPage();
    await loginTabletPage(tablet, DEVICE);
    await expect(tablet.locator('[data-rt="OPEN"]')).toBeVisible({ timeout: 10_000 });
    await assignDevice(request, fx.deviceId, fx.studentId, fx.sessionId);
    await expect(tablet.locator('.ink-live')).toBeVisible({ timeout: PUSH_MS });
    await expect(card).toContainText('온라인', { timeout: PUSH_MS });
    await expect(card.locator('.live-ink')).toHaveAttribute('data-strokes', '0', {
      timeout: PUSH_MS,
    });

    // SYNC-01: 작성 중 획이 강사 카드에 실시간 반영 (새로고침 없음)
    await drawStroke(tablet, [0.1, 0.3], [0.3, 0.7]);
    await drawStroke(tablet, [0.4, 0.3], [0.6, 0.7]);
    await expect(card.locator('.live-ink')).toHaveAttribute('data-strokes', '2', {
      timeout: PUSH_MS,
    });
    await expect(card).toContainText('풀이 중', { timeout: PUSH_MS });
    await expect(tablet.locator('.save-status')).toHaveAttribute('data-state', 'SERVER_SAVED');
    await page.screenshot({ path: 'tests/e2e/.results/m4-live-cards.png', fullPage: true });

    // 학생: 다 풀었어요 → 맞았어요 → 강사 확인 대기 → 강사 화면에 '확인 요청'
    await tablet.getByRole('button', { name: '다 풀었어요' }).click();
    await expect(tablet.locator('.learn-bar')).toContainText('자가채점');
    await expect(card).toContainText('자가채점', { timeout: PUSH_MS });
    await tablet.getByRole('button', { name: '맞았어요' }).click();
    await expect(tablet.getByText('선생님 확인을 기다리는 중')).toBeVisible();
    await expect(card).toContainText('확인 요청', { timeout: PUSH_MS });
    await expect(page.locator('.live-queue')).toContainText('확인 요청');

    // 강사: 카드에서 통과 → 태블릿이 폴링 없이 다음 상태로
    await card.getByRole('button', { name: '통과' }).click();
    await expect(tablet.getByText('모두 마쳤어요')).toBeVisible({ timeout: PUSH_MS });
    await expect(card).toContainText('오늘 활동 모두 완료', { timeout: PUSH_MS });
    await expect(page.locator('.live-queue')).toContainText('오늘 활동 완료');

    // 아웃 → 태블릿 연결이 끊기고 대기 화면 (AUTH-03), 강사 카드는 '태블릿 없음'
    await releaseDevice(request, fx.deviceId);
    await expect(tablet.locator('.waiting-panel')).toBeVisible({ timeout: PUSH_MS });
    await expect(card).toContainText('태블릿 없음', { timeout: PUSH_MS });
    await tabletCtx.close();
  } finally {
    await fx.cleanup();
  }
});
