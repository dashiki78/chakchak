import { expect, test, type Locator } from '@playwright/test';
import path from 'node:path';
import {
  assignDevice,
  createFixtureStudent,
  FIXTURES,
  loginTabletPage,
  loginTeacherApi,
  loginTeacherPage,
  releaseDevice,
} from './helpers.js';

/**
 * docs/13_USER_MANUAL.md 의 추가 화면 캡처 생성기 (수업 만들기, 개념·동영상·독립 세트 블록, 태블릿의 개념·영상 화면).
 * 나머지 그림(01~30)은 capture-guide.spec.ts 가 만든다. 기능 검증이 아니라 CAPTURE_GUIDE=1 일 때만 돈다:
 *   CAPTURE_GUIDE=1 pnpm test:e2e tests/e2e/capture-manual.spec.ts
 * 준비물: docker compose + db:seed(오늘 수업, 예시 교재, tablet-5).
 */
const DEVICE = 'tablet-5';
const OUT = 'docs/guide';
const SEED_BOOK = '예시 교재 (직접 제작)';

test.skip(!process.env.CAPTURE_GUIDE, '사용설명서 캡처 전용 (CAPTURE_GUIDE=1)');
test.setTimeout(240_000);

async function drag(target: Locator, from: [number, number], to: [number, number]) {
  const page = target.page();
  await target.scrollIntoViewIfNeeded();
  const box = (await target.boundingBox())!;
  await page.mouse.move(box.x + box.width * from[0], box.y + box.height * from[1]);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * to[0], box.y + box.height * to[1], { steps: 12 });
  await page.mouse.up();
}

test('사용설명서 추가 화면 캡처', async ({ browser, request }) => {
  await loginTeacherApi(request);
  const fx = await createFixtureStudent(request, DEVICE, '테스트학생');
  const stamp = Date.now() % 10000;
  const conceptTitle = `일차방정식의 뜻 ${stamp}`;
  const videoTitle = `이항 설명 영상 ${stamp}`;
  const setTitle = `일차방정식 프린트 ${stamp}`;
  const pc = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const tabletCtx = await browser.newContext({ viewport: { width: 1024, height: 768 } });
  const page = await pc.newPage();
  const shot = async (p = page, name: string, full = false) => {
    await p.waitForTimeout(400);
    await p.screenshot({ path: `${OUT}/${name}.png`, fullPage: full });
  };
  try {
    await loginTeacherPage(page);

    // 31 수업 만들기 (만들지는 않고 입력 화면만)
    await page.goto('/teacher/sessions');
    await page.getByRole('button', { name: '수업 만들기' }).click();
    await page.locator('.session-form select').selectOption({ index: 1 });
    await expect(page.locator('.session-form .check').first()).toBeVisible();
    await shot(page, '31-session-create');
    await page.getByRole('button', { name: '닫기' }).click();

    // 32 개념 설명 블록
    await page.getByRole('link', { name: '블록 보관함' }).click();
    await page.getByRole('link', { name: '개념 설명 블록' }).click();
    await page.getByPlaceholder('예: 일차방정식의 뜻').fill(conceptTitle);
    await page.getByRole('button', { name: '만들고 편집하기' }).click();
    await expect(page).toHaveURL(/\/teacher\/blocks\/[0-9a-f-]+$/);
    await page
      .getByPlaceholder('예: 일차방정식의 뜻, 등식의 성질 4가지, 이항 예시 2개')
      .fill('일차방정식의 뜻, 등식의 성질 4가지, 이항 예시 2개');
    await page.getByPlaceholder('예: 교재 24쪽을 펴고 기다리세요').fill('교재 24쪽을 펴 두세요');
    await shot(page, '32-block-concept');
    await page.getByRole('button', { name: '저장 후 게시' }).click();
    await expect(page.getByText('게시했습니다')).toBeVisible();

    // 33 동영상 블록
    await page.getByRole('link', { name: '블록 보관함' }).click();
    await page.getByRole('link', { name: '동영상 블록' }).click();
    await page.getByPlaceholder('예: 이항 설명 영상 (3분)').fill(videoTitle);
    await page.getByRole('button', { name: '만들고 편집하기' }).click();
    await page.locator('input[type=file]').setInputFiles(path.join(FIXTURES, 'tiny.mp4'));
    await expect(page.getByText('영상 업로드와 검증이 끝났습니다')).toBeVisible({
      timeout: 20_000,
    });
    await page.getByLabel('끝 지점(초, 비우면 끝까지)').fill('2');
    await shot(page, '33-block-video', true);
    await page.getByRole('button', { name: '저장 후 게시' }).click();
    await expect(page.getByText('게시했습니다')).toBeVisible();

    // 34 독립 문제 세트: 예시 교재 1~2쪽 → 단위 2개, 첫 단위에 정답
    await page.getByRole('link', { name: '블록 보관함' }).click();
    await page.getByRole('link', { name: '독립 문제 세트' }).click();
    await page.getByPlaceholder('예: 일차방정식 프린트 1').fill(setTitle);
    await page.getByRole('button', { name: '만들고 편집하기' }).click();
    await expect(page.locator('h1')).toContainText(setTitle);
    await page.getByLabel('교재 선택').selectOption({ label: SEED_BOOK });
    await page.getByLabel('페이지 범위').fill('1-2');
    await page.getByRole('button', { name: '페이지 2개를 단위로 추가' }).click();
    const units = page.locator('.unit-row');
    await expect(units).toHaveCount(2, { timeout: 30_000 });
    await units.nth(0).click();
    await expect(page.locator('.ink-live')).toBeVisible();
    await drag(page.locator('.ink-live'), [0.55, 0.2], [0.7, 0.3]);
    await expect(page.locator('.save-status')).toHaveAttribute('data-state', 'SERVER_SAVED');
    await expect(units.nth(0)).toContainText('정답 있음');
    await shot(page, '34-block-set', true);

    // 35 세 종류를 섞은 계획 (개념 → 영상) 게시
    await page.goto(`/teacher/sessions/${fx.sessionId}`);
    await page.getByRole('tab', { name: new RegExp(fx.name) }).click();
    const picker = page.locator('.block-picker');
    for (const t of [conceptTitle, videoTitle]) {
      await picker.getByPlaceholder('이름·교재 검색').fill(t);
      await picker.locator('li', { hasText: t }).getByRole('button', { name: '추가' }).click();
    }
    const rows = page.locator('.plan-block');
    await expect(rows).toHaveCount(2);
    await page.getByRole('button', { name: '저장 후 게시' }).click();
    await expect(page.getByText('계획을 게시했습니다')).toBeVisible();
    await expect(rows.nth(0).getByRole('button', { name: '설명 시작' })).toBeVisible();
    await shot(page, '35-plan-concept-start');

    // 36 태블릿: 개념 설명 대기 → 37 영상
    const tablet = await tabletCtx.newPage();
    await loginTabletPage(tablet, DEVICE);
    await assignDevice(request, fx.deviceId, fx.studentId, fx.sessionId);
    await expect(tablet.getByText('선생님의 설명을 기다리고 있어요')).toBeVisible({
      timeout: 15_000,
    });
    await shot(tablet, '36-tablet-concept');
    await rows.nth(0).getByRole('button', { name: '설명 시작' }).click();
    await expect(tablet.getByText('선생님이 설명 중이에요')).toBeVisible({ timeout: 15_000 });
    await rows.nth(0).getByRole('button', { name: '설명 끝 · 다음으로' }).click();
    await expect(tablet.locator('.video-panel')).toBeVisible({ timeout: 15_000 });
    await expect(tablet.locator('video')).toBeVisible();
    await shot(tablet, '37-tablet-video');

    await releaseDevice(request, fx.deviceId);
    await expect(tablet.locator('.waiting-panel')).toBeVisible({ timeout: 15_000 });
  } finally {
    await tabletCtx.close();
    await pc.close();
    await fx.cleanup();
  }
});
