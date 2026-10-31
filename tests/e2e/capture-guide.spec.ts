import { expect, test, type Locator, type Page } from '@playwright/test';
import { buildSamplePdf } from '../../apps/api/src/dev/sample-pdf.js';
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
  PASSWORD,
  TEACHER,
} from './helpers.js';

/**
 * docs/12_MANUAL_TEST_GUIDE.md 의 화면 캡처 생성기. 기능 검증이 아니라 안내서 이미지를 만드는 스크립트라
 * CAPTURE_GUIDE=1 일 때만 돈다:  CAPTURE_GUIDE=1 pnpm test:e2e tests/e2e/capture-guide.spec.ts
 * 결과: docs/guide/NN-*.png (깃허브에서 문서와 함께 보인다). 시드(오늘 수업, tablet-6, 원장 계정)가 필요하다.
 */
const DEVICE = 'tablet-6';
const OUT = 'docs/guide';
const PUSH_MS = 8_000;
const DIRECTOR = { email: 'director-a@chakchak.local', password: PASSWORD };

test.skip(!process.env.CAPTURE_GUIDE, '안내서 캡처 전용 (CAPTURE_GUIDE=1)');
test.setTimeout(240_000);

async function shot(page: Page, name: string, opts: { full?: boolean } = {}) {
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: opts.full ?? false });
}
async function drag(target: Locator, from: [number, number], to: [number, number]) {
  const page = target.page();
  await target.scrollIntoViewIfNeeded();
  const box = (await target.boundingBox())!;
  await page.mouse.move(box.x + box.width * from[0], box.y + box.height * from[1]);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * to[0], box.y + box.height * to[1], { steps: 12 });
  await page.mouse.up();
}

test('안내서 화면 캡처', async ({ browser, request }) => {
  await loginTeacherApi(request);
  const stamp = Date.now() % 10000;
  const fx = await createFixtureStudent(request, DEVICE, '테스트학생');
  const { ids: candIds } = await publishedProblemBlocks(request, [
    `복습문제A${stamp}`,
    `복습문제B${stamp}`,
  ]);
  const pc = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const tabletCtx = await browser.newContext({ viewport: { width: 1024, height: 768 } });
  const directorCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await pc.newPage();
  try {
    // 01 로그인
    await page.goto('/login');
    await page.getByPlaceholder('이메일').fill(TEACHER.email);
    await page.getByPlaceholder('비밀번호', { exact: true }).fill(TEACHER.password);
    await shot(page, '01-login');
    await page.getByRole('button', { name: '로그인', exact: true }).click();
    await expect(page).toHaveURL(/\/teacher\/sessions/);
    await shot(page, '02-sessions');

    // 03 PDF 교재함
    await page.goto('/teacher/materials');
    const title = `테스트 교재 ${stamp}`;
    const pdf = buildSamplePdf([
      // 예시 PDF 생성기는 영문·숫자만 그린다
      {
        heading: 'Chapter 1. Linear Equations',
        problems: ['Solve 2x + 3 = 11', 'Solve x / 4 = 3', 'Solve 5(x - 1) = 20'],
      },
      { heading: 'Chapter 2. Ratios', problems: ['Simplify 36 : 54'] },
    ]);
    await page.getByPlaceholder('교재 이름 (비우면 파일 이름)').fill(title);
    await page
      .locator('input[type=file]')
      .setInputFiles({ name: 'test.pdf', mimeType: 'application/pdf', buffer: pdf });
    const row = page.locator('tr', { hasText: title });
    await expect(row).toContainText('사용 가능');
    await shot(page, '03-materials');

    // 04 크롭 작업실
    await row.getByRole('link', { name: '크롭 작업실 열기' }).click();
    await expect(page.locator('.sel-overlay')).toBeVisible();
    await drag(page.locator('.sel-overlay'), [0.08, 0.13], [0.92, 0.26]);
    await shot(page, '04-crop-select');
    await page.keyboard.press('Enter');
    await expect(page.locator('.crop-list li')).toHaveCount(1);
    await drag(page.locator('.sel-overlay'), [0.08, 0.27], [0.92, 0.38]);
    await page.getByRole('button', { name: /크롭 저장/ }).click();
    await expect(page.locator('.crop-list li')).toHaveCount(2);
    await shot(page, '05-crop-list');

    // 06 정답 편집·게시
    await page.locator('.crop-list li a').last().click();
    await expect(page.locator('.ink-live')).toBeVisible();
    await drag(page.locator('.ink-live'), [0.15, 0.35], [0.3, 0.75]);
    await drag(page.locator('.ink-live'), [0.3, 0.35], [0.15, 0.75]);
    await expect(page.locator('.save-status')).toHaveAttribute('data-state', 'SERVER_SAVED');
    await shot(page, '06-answer');
    await page.getByRole('button', { name: '정답과 함께 게시' }).click();
    await expect(page.getByText('게시했습니다')).toBeVisible();
    await shot(page, '07-published');
    const blockTitle = `${title} p.1 문제 1`;

    // 08 블록 보관함
    await page.goto('/teacher/blocks');
    await page.getByPlaceholder('이름·교재 검색').fill(title);
    await expect(page.locator('.block-card').first()).toBeVisible();
    await shot(page, '08-blocks');

    // 09 수업 계획
    await page.goto(`/teacher/sessions/${fx.sessionId}`);
    await page.getByRole('tab', { name: new RegExp(fx.name) }).click();
    const picker = page.locator('.block-picker');
    await picker.getByPlaceholder('이름·교재 검색').fill(title);
    await picker
      .locator('li', { hasText: blockTitle })
      .getByRole('button', { name: '추가' })
      .click();
    await expect(page.locator('.plan-block')).toHaveCount(1);
    await page.locator('.plan-block input.minutes').fill('20');
    await page.getByPlaceholder('예: 확인문제 1~3 완료').fill('일차방정식 문제 1 완료');
    await shot(page, '09-plan');
    // 10 대체학습 후보
    const panel = page.locator('.fallback-panel');
    await panel.getByLabel(/자동으로/).check();
    for (const t of [`복습문제A${stamp}`, `복습문제B${stamp}`]) {
      await panel.getByLabel('대체 후보 검색').fill(t);
      await panel
        .locator('.fallback-results li', { hasText: t })
        .getByRole('button', { name: '후보 추가' })
        .click();
      await panel
        .locator('.fallback-cand', { hasText: t })
        .getByLabel(/이미 학습한 범위/)
        .check();
    }
    await panel.getByRole('button', { name: '대체학습 설정 저장' }).click();
    await expect(panel).toContainText('서버 저장됨');
    await panel.scrollIntoViewIfNeeded();
    await panel.screenshot({ path: `${OUT}/10-fallback-panel.png` });
    // 11 게시
    await page.getByRole('button', { name: '저장 후 게시' }).click();
    await expect(page.getByText('계획을 게시했습니다')).toBeVisible();
    await page.locator('.plan-editor').scrollIntoViewIfNeeded();
    await shot(page, '11-plan-published');

    // 12 태블릿 대기 화면 → 13 인/아웃
    const tablet = await tabletCtx.newPage();
    await loginTabletPage(tablet, DEVICE);
    await shot(tablet, '12-tablet-waiting');
    await page.goto('/teacher/devices');
    await expect(page.getByText('태블릿 6')).toBeVisible();
    await shot(page, '13-devices-before');
    await assignDevice(request, fx.deviceId, fx.studentId, fx.sessionId);
    await page.reload();
    await expect(page.locator('table')).toContainText(fx.name);
    await shot(page, '14-devices-assigned');

    // 15 학생 문제 화면 → 필기
    const canvas = tablet.locator('.ink-live');
    await expect(canvas).toBeVisible({ timeout: PUSH_MS });
    await shot(tablet, '15-tablet-problem');
    await drag(canvas, [0.1, 0.3], [0.25, 0.7]);
    await drag(canvas, [0.3, 0.3], [0.45, 0.7]);
    await expect(tablet.locator('.save-status')).toHaveAttribute('data-state', 'SERVER_SAVED');
    await shot(tablet, '16-tablet-writing');

    // 17 강사 라이브
    await page.goto(`/teacher/sessions/${fx.sessionId}/live`);
    await expect(page.locator('[data-rt="OPEN"]').first()).toBeVisible({ timeout: 10_000 });
    const card = page.locator(`.live-card[data-student="${fx.studentId}"]`);
    await expect(card.locator('.live-ink')).toHaveAttribute('data-strokes', '2', {
      timeout: PUSH_MS,
    });
    await card.scrollIntoViewIfNeeded();
    await shot(page, '17-live');

    // 18 ✋ → 대체학습 자동 배정
    await tablet.getByRole('button', { name: '✋ 선생님' }).click();
    const fbBar = tablet.locator('.fallback-bar');
    await expect(fbBar).toBeVisible({ timeout: PUSH_MS });
    await expect(fbBar).toHaveAttribute('data-fallback', 'ACTIVE', { timeout: PUSH_MS });
    await shot(tablet, '18-tablet-fallback');
    await expect(card).toContainText('대체학습', { timeout: PUSH_MS });
    await expect(page.locator('.live-queue')).toContainText('질문');
    await shot(page, '19-live-queue', { full: true });

    // 20 복귀 요청 → 원래 문제
    await card.getByRole('button', { name: '복귀 요청' }).click();
    await expect(fbBar).toBeHidden({ timeout: PUSH_MS });
    await expect(tablet.getByText('원래 문제로 돌아왔어요')).toBeVisible();
    await shot(tablet, '20-tablet-returned');
    await expect(card.getByRole('button', { name: '대체 이어 풀기' })).toBeVisible({
      timeout: PUSH_MS,
    });

    // 21 지도 시작 → 첨삭
    await card.getByRole('button', { name: '지도 시작' }).click();
    await expect(card).toContainText('지도 중', { timeout: PUSH_MS });
    await card.locator('.name').click();
    const focus = page.locator('.live-focus');
    await expect(focus.locator('.teacher-ink .ink-live')).toBeVisible({ timeout: 10_000 });
    await expect(focus.locator('.teacher-ink')).not.toHaveAttribute('data-layer', '');
    await focus.locator('.teacher-ink .ink-live').scrollIntoViewIfNeeded();
    await drag(focus.locator('.teacher-ink .ink-live'), [0.55, 0.3], [0.8, 0.7]);
    await expect(focus.locator('.teacher-ink .save-status')).toHaveAttribute(
      'data-state',
      'SERVER_SAVED',
      { timeout: PUSH_MS },
    );
    await shot(page, '21-live-annotate');
    await expect(tablet.locator('[data-teacher-strokes]')).toHaveAttribute(
      'data-teacher-strokes',
      '1',
      { timeout: PUSH_MS },
    );
    await shot(tablet, '22-tablet-annotated');

    // 23 교사 태블릿 첨삭 화면 (같은 강사의 두 번째 기기)
    const teacherTabCtx = await browser.newContext({ viewport: { width: 1024, height: 768 } });
    const tt = await teacherTabCtx.newPage();
    await loginTeacherPage(tt);
    await tt.goto(`/teacher/sessions/${fx.sessionId}/annotate`);
    await expect(tt.locator('[data-rt="OPEN"]')).toBeVisible({ timeout: 10_000 });
    const focusBar = tt.locator(`.focus-bar[data-focus="${fx.studentId}"]`);
    await expect(focusBar).toBeVisible({ timeout: PUSH_MS });
    await focusBar.getByRole('button', { name: '열기' }).click();
    await expect(tt.locator('.teacher-ink .ink-live')).toBeVisible({ timeout: 10_000 });
    await expect(tt.locator('.lease-bar[data-lease="blocked"]')).toBeVisible();
    await shot(tt, '23-annotate-tablet-lease');
    await teacherTabCtx.close();

    // 24 지도 끝 · 해결 → 학생 다 풀었어요 → 자가채점
    await focus.getByRole('button', { name: '지도 끝 · 해결' }).click();
    await expect(tablet.locator('.help-bar')).toBeHidden({ timeout: PUSH_MS });
    await tablet.getByRole('button', { name: '다 풀었어요' }).click();
    await expect(tablet.locator('.learn-bar')).toContainText('자가채점');
    await expect(tablet.getByRole('button', { name: '정답 숨기기' })).toBeVisible();
    await shot(tablet, '24-tablet-selfcheck');

    // 25 원장 관제 → 지원 필요 → 26 강사 확인
    const director = await directorCtx.newPage();
    await director.goto('/login');
    await director.getByPlaceholder('이메일').fill(DIRECTOR.email);
    await director.getByPlaceholder('비밀번호', { exact: true }).fill(DIRECTOR.password);
    await director.getByRole('button', { name: '로그인', exact: true }).click();
    await expect(director).toHaveURL(/\/director\/live/);
    const sess = director.locator(`.director-session[data-session="${fx.sessionId}"]`);
    await expect(sess).toBeVisible({ timeout: 10_000 });
    const drow = sess.locator(`tr[data-student="${fx.studentId}"]`);
    await drow.click();
    await expect(director.locator('.director-side .live-ink')).toBeVisible({ timeout: 10_000 });
    await director.getByLabel('지원 메모').fill('자가채점 확인 부탁해요');
    await shot(director, '25-director');
    await director.getByRole('button', { name: '지원 필요 표시' }).click();
    const bar = page.locator('.support-bar[data-support="OPEN"]');
    await expect(bar).toBeVisible({ timeout: PUSH_MS });
    await page.locator('.topbar').first().scrollIntoViewIfNeeded();
    await shot(page, '26-live-support');
    await bar.getByRole('button', { name: '확인 응답' }).click();
    await expect(sess.locator('.support-list [data-support="ACK"]')).toBeVisible({
      timeout: PUSH_MS,
    });
    await shot(director, '27-director-acked');

    // 28 맞았어요 → 완료, 29 수업 기록
    await tablet.getByRole('button', { name: '맞았어요' }).click();
    await expect(tablet.getByText('모두 마쳤어요')).toBeVisible({ timeout: PUSH_MS });
    await shot(tablet, '28-tablet-done');
    await page.goto(`/teacher/sessions/${fx.sessionId}/report`);
    const st = page.locator(`.report-student[data-student="${fx.studentId}"]`);
    await expect(st).toBeVisible({ timeout: 10_000 });
    await st.getByRole('button', { name: '상세' }).click();
    await st.getByPlaceholder('예: 확인문제 1~3, 심화 1 중 2번까지').fill('일차방정식 문제 1 완료');
    await st.getByPlaceholder('예: RPM 3-2 홀수').fill('RPM 3-2 홀수');
    await st.scrollIntoViewIfNeeded();
    await st.screenshot({ path: `${OUT}/29-report-student.png` });
    await st.getByRole('button', { name: '저장하고 확정' }).click();
    await expect(st).toContainText('확정 ·', { timeout: 10_000 });
    await st.screenshot({ path: `${OUT}/30-report-finalized.png` });

    // 31 아웃
    await releaseDevice(request, fx.deviceId);
    await expect(tablet.locator('.waiting-panel')).toBeVisible({ timeout: PUSH_MS });
    void candIds;
  } finally {
    await directorCtx.close();
    await tabletCtx.close();
    await pc.close();
    await fx.cleanup();
  }
});
