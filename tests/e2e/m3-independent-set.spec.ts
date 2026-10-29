import { expect, test, type Page } from '@playwright/test';
import {
  assignDevice,
  createFixtureStudent,
  loginTabletPage,
  loginTeacherApi,
  loginTeacherPage,
  publishedProblemBlocks,
  releaseDevice,
} from './helpers.js';

/**
 * M3-3 종단 흐름 (02 §5, 03 §4, GRADE-03):
 * 강사: 독립 문제 세트 제작 → 예시 교재 1~2쪽을 페이지 단위로(브라우저 pdf.js 렌더·업로드) → 크롭 문항 2개를 한 묶음 단위로(이미지 합성·업로드)
 *       → 순서 조정 → 단위 1·2에 손글씨 정답, 단위 3은 강사 직접 확인 → 게시 → 계획에 넣고 게시
 * 태블릿: 1쪽 (1/3) 풀이→채점 → 묶음 (2/3) → 2쪽 (3/3) → 모두 마침. 강사 화면에 완료 3/3.
 * 준비물: docker compose + db:seed(예시 교재 3쪽, 오늘 수업, tablet-3).
 */
const DEVICE = 'tablet-3';
const SEED_BOOK = '예시 교재 (직접 제작)';

async function drawStroke(page: Page, from: [number, number], to: [number, number]) {
  const box = (await page.locator('.ink-live').boundingBox())!;
  await page.mouse.move(box.x + box.width * from[0], box.y + box.height * from[1]);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * to[0], box.y + box.height * to[1], { steps: 10 });
  await page.mouse.up();
}

test('독립 세트: 페이지 2개 + 크롭 묶음 1개 → 단위별 정답 → 게시 → 태블릿에서 단위별 풀이·채점 3회', async ({
  page,
  browser,
  request,
}) => {
  await loginTeacherApi(request);
  const fx = await createFixtureStudent(request, DEVICE, '세트학생');
  const stamp = Date.now() % 100000;
  const { textbookTitle } = await publishedProblemBlocks(request, [
    `세트문제A${stamp}`,
    `세트문제B${stamp}`,
  ]);
  const setTitle = `프린트세트${stamp}`;
  try {
    await loginTeacherPage(page);

    // 1. 세트 만들기
    await page.getByRole('link', { name: '블록 보관함' }).click();
    await page.getByRole('link', { name: '독립 문제 세트' }).click();
    await page.getByPlaceholder('예: 일차방정식 프린트 1').fill(setTitle);
    await page.getByRole('button', { name: '만들고 편집하기' }).click();
    await expect(page.locator('h1')).toContainText(setTitle);

    // 2. 예시 교재 1~2쪽 → 페이지 단위 2개 (브라우저가 pdf.js로 렌더해 업로드)
    await page.getByLabel('교재 선택').selectOption({ label: SEED_BOOK });
    await page.getByLabel('페이지 범위').fill('1-2');
    await page.getByRole('button', { name: '페이지 2개를 단위로 추가' }).click();
    const rows = page.locator('.unit-row');
    await expect(rows).toHaveCount(2, { timeout: 30_000 });
    const labelOf = (i: number) => rows.nth(i).locator('input.unit-label');
    await expect(labelOf(0)).toHaveValue('1쪽');
    await expect(labelOf(1)).toHaveValue('2쪽');
    await expect(rows.nth(0)).toContainText('정답 없음');

    // 3. 크롭 문항 2개를 한 묶음으로
    await page.getByRole('button', { name: '크롭 문항 묶기' }).click();
    await page.getByLabel('교재 선택').selectOption({ label: textbookTitle });
    await page
      .locator('.source-item', { hasText: `세트문제A${stamp}` })
      .locator('input')
      .check();
    await page
      .locator('.source-item', { hasText: `세트문제B${stamp}` })
      .locator('input')
      .check();
    await page.getByLabel('묶음 이름').fill('문제 1~2');
    await page.getByRole('button', { name: '문항 2개를 한 단위로 묶기' }).click();
    await expect(rows).toHaveCount(3, { timeout: 30_000 });
    await expect(labelOf(2)).toHaveValue('문제 1~2');
    await expect(rows.nth(2)).toContainText('묶음');

    // 4. 묶음을 두 번째로 올리기 → [1쪽, 문제 1~2, 2쪽]
    await rows.nth(2).getByRole('button', { name: '문제 1~2 위로' }).click();
    await expect(labelOf(1)).toHaveValue('문제 1~2');
    await expect(labelOf(2)).toHaveValue('2쪽');
    await expect(page.getByRole('button', { name: '세트 게시' })).toBeDisabled();

    // 5. 단위 1·2 정답 손글씨, 단위 3은 강사 직접 확인
    for (const i of [0, 1]) {
      await rows.nth(i).click();
      await expect(page.locator('.set-answer h2')).toContainText(`${i + 1}.`);
      await expect(page.locator('.ink-live')).toBeVisible();
      await drawStroke(page, [0.2, 0.2], [0.6, 0.4]);
      await expect(page.locator('.save-status')).toHaveAttribute('data-state', 'SERVER_SAVED');
      await expect(rows.nth(i)).toContainText('정답 있음');
    }
    await rows.nth(2).click();
    await page.getByRole('button', { name: '강사 직접 확인으로' }).click();
    await expect(rows.nth(2)).toContainText('강사 직접 확인');
    await page.screenshot({ path: 'tests/e2e/.results/m3-set-editor.png', fullPage: true });
    await page.getByRole('button', { name: '세트 게시' }).click();
    await expect(page.getByText('게시했습니다')).toBeVisible();

    // 6. 계획에 세트만 넣고 게시
    await page.getByRole('link', { name: '오늘 수업 · 계획' }).click();
    await page
      .locator('.panel', { hasText: '오늘' })
      .first()
      .getByRole('link', { name: '계획 열기' })
      .first()
      .click();
    await page.getByRole('tab', { name: new RegExp(fx.name) }).click();
    const picker = page.locator('.block-picker');
    await picker.getByPlaceholder('이름·교재 검색').fill(setTitle);
    await picker.locator('li', { hasText: setTitle }).getByRole('button', { name: '추가' }).click();
    await expect(page.locator('.plan-block')).toHaveCount(1);
    await expect(page.locator('.plan-block').first()).toContainText('3단위');
    await page.getByRole('button', { name: '저장 후 게시' }).click();
    await expect(page.getByText('계획을 게시했습니다')).toBeVisible();

    // 7. 태블릿: 단위별 풀이·채점
    const tabletCtx = await browser.newContext();
    const tablet = await tabletCtx.newPage();
    await loginTabletPage(tablet, DEVICE);
    await assignDevice(request, fx.deviceId, fx.studentId, fx.sessionId);
    const expectUnit = async (label: string, pos: string) => {
      await expect(tablet.locator('.ink-live')).toBeVisible({ timeout: 15_000 });
      await expect(tablet.locator('.learn-bar')).toContainText(label);
      await expect(tablet.locator('.learn-bar')).toContainText(pos);
    };
    await expectUnit('1쪽', '(1/3)');
    await tablet.screenshot({ path: 'tests/e2e/.results/m3-set-student.png', fullPage: true });
    for (const [label, pos] of [
      ['1쪽', '(1/3)'],
      ['문제 1~2', '(2/3)'],
      ['2쪽', '(3/3)'],
    ] as const) {
      await expectUnit(label, pos);
      await drawStroke(tablet, [0.1, 0.2], [0.3, 0.5]);
      await expect(tablet.locator('.save-status')).toHaveAttribute('data-state', 'SERVER_SAVED');
      await tablet.getByRole('button', { name: '다 풀었어요' }).click();
      await expect(tablet.locator('.learn-bar')).toContainText('자가채점');
      await tablet.getByRole('button', { name: '맞았어요' }).click();
    }
    await expect(tablet.getByText('모두 마쳤어요')).toBeVisible({ timeout: 15_000 });

    await page.reload();
    await expect(page.locator('.plan-block').first()).toContainText('완료 3/3');

    await releaseDevice(request, fx.deviceId);
    await expect(tablet.locator('.waiting-panel')).toBeVisible({ timeout: 15_000 });
    await tabletCtx.close();
  } finally {
    await fx.cleanup();
  }
});
