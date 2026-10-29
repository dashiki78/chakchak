import { expect, test } from '@playwright/test';
import path from 'node:path';
import {
  assignDevice,
  createFixtureStudent,
  FIXTURES,
  loginTabletPage,
  loginTeacherApi,
  loginTeacherPage,
  publishedProblemBlocks,
  releaseDevice,
} from './helpers.js';

/**
 * M3-2 종단 흐름 (02 §3, PLAN-01 세 종류 혼합):
 * 강사: 보관함에서 개념 설명 블록·동영상 블록(WebM 업로드, 구간 0–2초) 제작·게시 → 계획 [개념, 영상, 문제] 게시
 * 태블릿: 개념 대기 화면 → 강사 ‘설명 시작’ → ‘설명 중’ → ‘설명 끝’ → 영상 재생·구간 끝 도달·위치 저장 →
 * 새로고침 후 이어 보기 표시 → ‘다 봤어요’ → 문제 블록(3/3). 재생은 Playwright Chromium(WebM)에서만 확인했다.
 * 준비물: docker compose + db:seed(오늘 수업·tablet-4).
 */
const DEVICE = 'tablet-4';

test('개념 설명·동영상 블록 제작 → 세 종류 계획 → 강사 설명 시작/끝 → 영상 위치 저장·복원·완료 → 문제', async ({
  page,
  browser,
  request,
}) => {
  await loginTeacherApi(request);
  const fx = await createFixtureStudent(request, DEVICE, '개념학생');
  const stamp = Date.now() % 100000;
  await publishedProblemBlocks(request, [`개념문제${stamp}`]);
  const conceptTitle = `개념설명${stamp}`;
  const videoTitle = `영상블록${stamp}`;
  try {
    await loginTeacherPage(page);

    // 1. 개념 설명 블록 제작·게시
    await page.getByRole('link', { name: '블록 보관함' }).click();
    await page.getByRole('link', { name: '개념 설명 블록' }).click();
    await page.getByPlaceholder('예: 일차방정식의 뜻').fill(conceptTitle);
    await page.getByRole('button', { name: '만들고 편집하기' }).click();
    await expect(page).toHaveURL(/\/teacher\/blocks\/[0-9a-f-]+$/);
    await page
      .getByPlaceholder('예: 일차방정식의 뜻, 등식의 성질 4가지, 이항 예시 2개')
      .fill('등식의 성질 4가지');
    await page.getByPlaceholder('예: 교재 24쪽을 펴고 기다리세요').fill('교재 24쪽을 펴 두세요');
    await page.getByRole('button', { name: '저장 후 게시' }).click();
    await expect(page.getByText('게시했습니다')).toBeVisible();

    // 2. 동영상 블록: WebM 업로드 → 구간 0–2초 → 게시
    await page.getByRole('link', { name: '블록 보관함' }).click();
    await page.getByRole('link', { name: '동영상 블록' }).click();
    await page.getByPlaceholder('예: 이항 설명 영상 (3분)').fill(videoTitle);
    await page.getByRole('button', { name: '만들고 편집하기' }).click();
    await expect(page.getByText('영상 파일 또는 YouTube 주소가 있어야')).toBeVisible();
    await page.locator('input[type=file]').setInputFiles(path.join(FIXTURES, 'tiny.webm'));
    await expect(page.getByText('영상 업로드와 검증이 끝났습니다')).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.locator('video')).toBeVisible(); // 미리보기
    await page.getByLabel('끝 지점(초, 비우면 끝까지)').fill('2');
    await page.getByRole('button', { name: '저장 후 게시' }).click();
    await expect(page.getByText('게시했습니다')).toBeVisible();
    await page.screenshot({ path: 'tests/e2e/.results/m3-video-editor.png', fullPage: true });

    // 3. 계획 [개념, 영상, 문제] 게시
    await page.getByRole('link', { name: '오늘 수업 · 계획' }).click();
    await page
      .locator('.panel', { hasText: '오늘' })
      .first()
      .getByRole('link', { name: '계획 열기' })
      .first()
      .click();
    await page.getByRole('tab', { name: new RegExp(fx.name) }).click();
    const picker = page.locator('.block-picker');
    for (const t of [conceptTitle, videoTitle, `개념문제${stamp}`]) {
      await picker.getByPlaceholder('이름·교재 검색').fill(t);
      await picker.locator('li', { hasText: t }).getByRole('button', { name: '추가' }).click();
    }
    const rows = page.locator('.plan-block');
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(0)).toContainText('개념 설명');
    await expect(rows.nth(1)).toContainText('동영상');
    await expect(rows.nth(2)).toContainText('한 문제');
    await page.getByRole('button', { name: '저장 후 게시' }).click();
    await expect(page.getByText('계획을 게시했습니다')).toBeVisible();
    await expect(rows.nth(0).getByRole('button', { name: '설명 시작' })).toBeVisible();

    // 4. 태블릿: 개념 대기 화면
    const tabletCtx = await browser.newContext();
    const tablet = await tabletCtx.newPage();
    await loginTabletPage(tablet, DEVICE);
    await assignDevice(request, fx.deviceId, fx.studentId, fx.sessionId);
    await expect(tablet.getByText('선생님의 설명을 기다리고 있어요')).toBeVisible({
      timeout: 15_000,
    });
    await expect(tablet.locator('.concept-notes')).toContainText('교재 24쪽을 펴 두세요');
    await expect(tablet.locator('body')).not.toContainText('등식의 성질'); // 강사 메모 비노출

    // 5. 강사: 설명 시작 → 태블릿 '설명 중' → 설명 끝 → 태블릿 영상
    await rows.nth(0).getByRole('button', { name: '설명 시작' }).click();
    await expect(rows.nth(0)).toContainText('진행 중');
    await expect(tablet.getByText('선생님이 설명 중이에요')).toBeVisible({ timeout: 15_000 });
    await rows.nth(0).getByRole('button', { name: '설명 끝 · 다음으로' }).click();
    await expect(rows.nth(0)).toContainText('완료');
    await expect(rows.nth(0)).toContainText('잠김');
    await expect(tablet.locator('.video-panel')).toBeVisible({ timeout: 15_000 });
    await expect(tablet.locator('.video-panel .learn-bar')).toContainText('2/3');

    // 6. 영상 재생 → 2초 구간 끝 → 위치 저장 → 새로고침 후 이어 보기 표시
    await expect(tablet.locator('video')).toBeVisible();
    await tablet.evaluate(() => (document.querySelector('video') as HTMLVideoElement).play());
    await expect(tablet.getByText('지정한 구간을 다 봤어요.')).toBeVisible({ timeout: 20_000 });
    await expect(tablet.locator('[data-progress-state="SAVED"]')).toBeVisible();
    await tablet.reload();
    await expect(tablet.locator('.video-panel')).toBeVisible();
    // 서버에 저장된 위치에서 이어 본다. 끝 지점(2초)에 닿은 채 저장됐으면 시작 지점으로 돌아간다 (ADR-008)
    const saved = await tablet.evaluate(async () => {
      const a = await fetch('/api/v1/me/current-activity', { credentials: 'include' }).then((r) =>
        r.json(),
      );
      return a.activity.video as {
        positionSec: number;
        positionSavedAt: string | null;
        startSec: number;
        endSec: number | null;
      };
    });
    expect(saved.positionSavedAt).toBeTruthy();
    expect(saved.positionSec).toBeGreaterThanOrEqual(1);
    const expectedStart =
      saved.endSec !== null && saved.positionSec >= saved.endSec
        ? saved.startSec
        : Math.max(saved.startSec, saved.positionSec);
    await expect
      .poll(() =>
        tablet.evaluate(
          () => (document.querySelector('video') as HTMLVideoElement | null)?.currentTime ?? -1,
        ),
      )
      .toBeGreaterThanOrEqual(expectedStart - 0.1);
    await expect(tablet.locator('.video-panel .learn-bar')).toContainText(/이어 보기|저장됨/);
    await tablet.screenshot({ path: 'tests/e2e/.results/m3-video-student.png', fullPage: true });

    // 7. 다 봤어요 → 문제 블록 3/3
    await tablet.getByRole('button', { name: '다 봤어요' }).click();
    await expect(tablet.locator('.ink-live')).toBeVisible({ timeout: 15_000 });
    await expect(tablet.locator('.learn-bar')).toContainText(`개념문제${stamp}`);
    await expect(tablet.locator('.learn-bar')).toContainText('3/3');
    await expect(tablet.locator('.outline li').nth(1)).toContainText('완료');

    // 강사 화면 새로고침: 영상 완료
    await page.reload();
    await expect(page.locator('.plan-block').nth(1)).toContainText('완료');

    await releaseDevice(request, fx.deviceId);
    await expect(tablet.locator('.waiting-panel')).toBeVisible({ timeout: 15_000 });
    await tabletCtx.close();
  } finally {
    await fx.cleanup();
  }
});
