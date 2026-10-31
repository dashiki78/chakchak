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
 * M5 종단 흐름 (02 §7, 03 §7, FALL-01/03/04/06):
 * 강사가 계획 화면에서 기학습 범위 후보 2개를 ‘확인’하고 자동 배정을 켠다 → 학생이 ✋ 누르면 새 문제가 자동 배정되고
 * 원래 질문 바는 유지된다 → 강사 ‘복귀 요청’ → 학생 기기가 필기를 저장하고 원래 문제·필기로 돌아간다 →
 * ‘대체 이어 풀기’로 같은 문제가 ‘이어서’ 열린다 → 완료하면 다음 새 문제가 자동 배정된다 → 강사가 지도를 시작하면
 * 자동 복귀 명령이 가고 원래 문제로 돌아온다. 준비물: docker compose + db:seed(오늘 수업, tablet-5).
 */
const DEVICE = 'tablet-5';
const PUSH_MS = 6_000;

async function drawStroke(target: Locator, from: [number, number], to: [number, number]) {
  const page = target.page();
  await target.scrollIntoViewIfNeeded();
  const box = (await target.boundingBox())!;
  await page.mouse.move(box.x + box.width * from[0], box.y + box.height * from[1]);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * to[0], box.y + box.height * to[1], { steps: 10 });
  await page.mouse.up();
}

test('대체학습: 후보 설정 → ✋ 자동 배정(원래 질문 유지) → 복귀 요청 → 원래 문제 복원 → 이어 풀기 → 완료 후 다음 문제 → 지도 시작 시 자동 복귀', async ({
  page,
  browser,
  request,
}) => {
  await loginTeacherApi(request);
  const fx = await createFixtureStudent(request, DEVICE, '대체학생');
  const stamp = Date.now() % 100000;
  const { ids } = await publishedProblemBlocks(request, [
    `원래문제${stamp}`,
    `대체후보A${stamp}`,
    `대체후보B${stamp}`,
  ]);
  const tabletCtx = await browser.newContext();
  try {
    // 계획: 원래 문제 하나 게시 (API)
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

    // 강사 PC: 계획 화면에서 대체 후보 2개 추가·확인, 자동 배정 켜기 (UI)
    await loginTeacherPage(page);
    await page.goto(`/teacher/sessions/${fx.sessionId}`);
    await page.getByRole('tab', { name: new RegExp(fx.name) }).click();
    const panel = page.locator('.fallback-panel');
    await expect(panel).toBeVisible();
    await panel.getByLabel(/자동으로/).check();
    for (const title of [`대체후보A${stamp}`, `대체후보B${stamp}`]) {
      await panel.getByLabel('대체 후보 검색').fill(title);
      await panel
        .locator('.fallback-results li', { hasText: title })
        .getByRole('button', { name: '후보 추가' })
        .click();
      await expect(panel.locator('.fallback-cand', { hasText: title })).toBeVisible();
      await panel
        .locator('.fallback-cand', { hasText: title })
        .getByLabel(/이미 학습한 범위/)
        .check();
    }
    await panel.getByRole('button', { name: '대체학습 설정 저장' }).click();
    await expect(panel).toContainText('서버 저장됨');
    await expect(panel).toContainText('배정 가능한 새 단위 2개');
    await page.screenshot({ path: 'tests/e2e/.results/m5-fallback-plan.png', fullPage: true });

    // 강사 라이브
    await page.goto(`/teacher/sessions/${fx.sessionId}/live`);
    await expect(page.locator('[data-rt="OPEN"]').first()).toBeVisible({ timeout: 10_000 });
    const card = page.locator(`.live-card[data-student="${fx.studentId}"]`);

    // 학생 태블릿: 인 → 원래 문제에 한 획 → ✋ → 새 문제 자동 배정, 원래 질문 바 유지
    const tablet = await tabletCtx.newPage();
    await loginTabletPage(tablet, DEVICE);
    await assignDevice(request, fx.deviceId, fx.studentId, fx.sessionId);
    const canvas = tablet.locator('.ink-live');
    await expect(canvas).toBeVisible({ timeout: PUSH_MS });
    await expect(tablet.locator('.learn-bar')).toContainText(`원래문제${stamp}`);
    await drawStroke(canvas, [0.1, 0.2], [0.3, 0.6]);
    await expect(tablet.locator('.save-status')).toHaveAttribute('data-state', 'SERVER_SAVED');
    await tablet.getByRole('button', { name: '✋ 선생님' }).click();
    const fbBar = tablet.locator('.fallback-bar');
    await expect(fbBar).toBeVisible({ timeout: PUSH_MS });
    await expect(fbBar).toContainText('선생님을 기다리는 동안');
    await expect(fbBar).toContainText(`원래 문제: 원래문제${stamp}`);
    await expect(fbBar.locator('.help-bar.origin')).toContainText('선생님께 요청했어요');
    await expect(tablet.locator('.learn-bar')).toContainText(`대체후보A${stamp}`);
    await expect(fbBar).toHaveAttribute('data-fallback', 'ACTIVE', { timeout: PUSH_MS }); // 표시 확인 뒤
    await expect(tablet.locator('.outline li.fallback')).toContainText(`대체후보A${stamp}`);
    await expect(card).toContainText('대체학습', { timeout: PUSH_MS });
    await expect(card).toContainText('✋ 질문');
    await tablet.screenshot({ path: 'tests/e2e/.results/m5-fallback-tablet.png', fullPage: true });

    // 대체 문제에 한 획 → 강사 ‘복귀 요청’ → 학생이 원래 문제·필기로 돌아온다 (FALL-04)
    await drawStroke(canvas, [0.5, 0.2], [0.7, 0.6]);
    await expect(tablet.locator('.save-status')).toHaveAttribute('data-state', 'SERVER_SAVED');
    await card.getByRole('button', { name: '복귀 요청' }).click();
    await expect(fbBar).toBeHidden({ timeout: PUSH_MS });
    await expect(tablet.locator('.learn-bar')).toContainText(`원래문제${stamp}`);
    await expect(tablet.getByText('원래 문제로 돌아왔어요')).toBeVisible();
    await expect(card.locator('.live-ink')).toHaveAttribute('data-strokes', '1', {
      timeout: PUSH_MS,
    });
    await expect(tablet.locator('.help-bar[data-help="OPEN"]')).toBeVisible(); // 원래 질문 그대로
    await expect(card.getByRole('button', { name: '대체 이어 풀기' })).toBeVisible({
      timeout: PUSH_MS,
    });

    // 이어 풀기 → 같은 대체 문제가 ‘이어서’ 열리고 획이 남아 있다 (FALL-06)
    await card.getByRole('button', { name: '대체 이어 풀기' }).click();
    await expect(fbBar).toBeVisible({ timeout: PUSH_MS });
    await expect(fbBar).toHaveAttribute('data-fallback-kind', 'RESUME');
    await expect(fbBar).toContainText('이어서');
    await expect(tablet.locator('.learn-bar')).toContainText(`대체후보A${stamp}`);
    await expect(card.locator('.live-ink')).toHaveAttribute('data-strokes', '1', {
      timeout: PUSH_MS,
    }); // 대체 문제의 이전 획
    await expect(card).toContainText('대체 이어 풀기', { timeout: PUSH_MS });

    // 대체 문제 완료 → 아직 기다리는 중이므로 다음 새 문제(B) 자동 배정
    await tablet.getByRole('button', { name: '다 풀었어요' }).click();
    await expect(tablet.locator('.learn-bar')).toContainText('자가채점');
    await tablet.getByRole('button', { name: '맞았어요' }).click();
    await expect(tablet.locator('.learn-bar')).toContainText(`대체후보B${stamp}`, {
      timeout: PUSH_MS,
    });
    await expect(fbBar).toHaveAttribute('data-fallback-kind', 'NEW');
    await expect(card).toContainText(`대체후보B${stamp}`, { timeout: PUSH_MS });

    // 강사 지도 시작 → 자동 복귀 → 원래 문제, 질문은 ‘함께 보는 중’
    await card.getByRole('button', { name: '지도 시작' }).click();
    await expect(fbBar).toBeHidden({ timeout: PUSH_MS });
    await expect(tablet.locator('.learn-bar')).toContainText(`원래문제${stamp}`);
    await expect(tablet.locator('.help-bar[data-help="IN_SERVICE"]')).toBeVisible({
      timeout: PUSH_MS,
    });
    await expect(card).toContainText('지도 중', { timeout: PUSH_MS });
    await expect(card.getByRole('button', { name: '대체 이어 풀기' })).toBeVisible({
      timeout: PUSH_MS,
    });
    await page.screenshot({ path: 'tests/e2e/.results/m5-fallback-live.png', fullPage: true });

    await releaseDevice(request, fx.deviceId);
    await expect(tablet.locator('.waiting-panel')).toBeVisible({ timeout: PUSH_MS });
  } finally {
    await tabletCtx.close();
    await fx.cleanup();
  }
});
