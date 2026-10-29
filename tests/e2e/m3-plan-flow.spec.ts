import { expect, test } from '@playwright/test';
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
 * M3-1 종단 흐름 (07 §1 3단계의 계획 부분, PLAN-01 재정렬·게시):
 * 강사 PC: 로그인 → [오늘 수업 · 계획] → 오늘 수업 → 학생 탭 → 보관함에서 블록 2개 추가 → 순서 바꾸기 → 초안 저장(서버 ACK) → 게시
 * 태블릿: 기기 로그인 → 강사가 인 → 첫 블록이 계획 순서대로 열린다 → 강사가 게시 후 미시작 항목을 추가하면 outline에 즉시 반영.
 * 준비물: docker compose + db:seed(오늘 수업·tablet-5). 게시 블록과 fixture 학생은 여기서 만들고 지운다.
 */
const DEVICE = 'tablet-5';

test('강사: 수업 → 학생 계획에 블록 2개·재정렬·저장·게시 → 태블릿에 첫 블록 → 게시 후 항목 추가 즉시 반영', async ({
  page,
  browser,
  request,
}) => {
  await loginTeacherApi(request);
  const fx = await createFixtureStudent(request, DEVICE, '계획학생');
  const stamp = Date.now() % 100000;
  const titles = [`계획문제A${stamp}`, `계획문제B${stamp}`, `계획문제C${stamp}`];
  await publishedProblemBlocks(request, titles);
  const [A, B, C] = titles as [string, string, string];
  try {
    await loginTeacherPage(page);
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
    await loginTabletPage(tablet, DEVICE);
    await assignDevice(request, fx.deviceId, fx.studentId, fx.sessionId);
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
    await releaseDevice(request, fx.deviceId);
    await expect(tablet.locator('.waiting-panel')).toBeVisible({ timeout: 15_000 });
    await tabletCtx.close();
  } finally {
    await fx.cleanup();
  }
});
