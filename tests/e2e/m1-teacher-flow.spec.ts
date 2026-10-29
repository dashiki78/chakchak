import { expect, test, type Page } from '@playwright/test';
import { buildSamplePdf } from '../../apps/api/src/dev/sample-pdf.js';

/**
 * M1 종단 흐름 (07 §1 1~2단계): 교사 로그인 → PDF 등록 → 같은 페이지에서 크롭 3개 → 정답 필기 → 게시
 * → 새 브라우저 컨텍스트에서 다시 로그인해 보관함·정답이 서버에서 복원되는지 확인.
 * 시드 계정(README)을 쓴다. 학생 배정은 계획 화면(m3-plan-flow.spec.ts)에서 검증한다.
 */
const TEACHER = {
  email: 'teacher-a@chakchak.local',
  password: process.env.SEED_PASSWORD ?? 'chakchak-dev-1234',
};

async function login(page: Page) {
  await page.goto('/login');
  await page.getByPlaceholder('이메일').fill(TEACHER.email);
  await page.getByPlaceholder('비밀번호', { exact: true }).fill(TEACHER.password);
  await page.getByRole('button', { name: '로그인', exact: true }).click();
  await expect(page).toHaveURL(/\/teacher\/sessions/);
  await page.getByRole('link', { name: 'PDF 교재함' }).click();
  await expect(page).toHaveURL(/\/teacher\/materials/);
}

async function dragSelect(page: Page, from: [number, number], to: [number, number]) {
  const overlay = page.locator('.sel-overlay');
  const box = (await overlay.boundingBox())!;
  const p = (f: [number, number]) => [box.x + box.width * f[0], box.y + box.height * f[1]] as const;
  const [x1, y1] = p(from);
  const [x2, y2] = p(to);
  await page.mouse.move(x1, y1);
  await page.mouse.down();
  await page.mouse.move(x2, y2, { steps: 8 });
  await page.mouse.up();
  await expect(page.locator('.sel')).toBeVisible();
}

test('PDF 등록 → 연속 크롭 3개 → 정답 → 게시 → 재접속 복원', async ({ page, browser }) => {
  const title = `E2E 교재 ${Date.now()}`;
  await login(page);

  // 1. PDF 등록 (브라우저에서 먼저 열어 페이지 수 확인 후 업로드)
  const pdf = buildSamplePdf([
    { heading: 'E2E Chapter', problems: ['Solve 2x = 10', 'Simplify 3/9', 'Find 10% of 50'] },
    { heading: 'Page two', problems: ['x + 1 = 2'] },
  ]);
  await page.getByPlaceholder('교재 이름 (비우면 파일 이름)').fill(title);
  await page
    .locator('input[type=file]')
    .setInputFiles({ name: 'e2e.pdf', mimeType: 'application/pdf', buffer: pdf });
  const row = page.locator('tr', { hasText: title });
  await expect(row).toBeVisible();
  await expect(row).toContainText('사용 가능');
  await expect(row.locator('td').nth(3)).toHaveText('2'); // 페이지 수

  // 2. 크롭 작업실: 같은 페이지에서 3개 연속 (PDF-05), 반대 방향 드래그 포함 (PDF-02)
  await row.getByRole('link', { name: '크롭 작업실 열기' }).click();
  await expect(page.locator('.sel-overlay')).toBeVisible();
  const regions: [[number, number], [number, number]][] = [
    [
      [0.08, 0.13],
      [0.92, 0.26],
    ],
    [
      [0.92, 0.38],
      [0.08, 0.27],
    ], // 반대 방향
    [
      [0.08, 0.4],
      [0.92, 0.52],
    ],
  ];
  for (let i = 0; i < regions.length; i++) {
    await dragSelect(page, regions[i]![0], regions[i]![1]);
    if (i === 2) await page.getByRole('button', { name: /크롭 저장/ }).click();
    else await page.keyboard.press('Enter');
    await expect(page.locator('.crop-list li')).toHaveCount(i + 1);
  }
  await expect(page.locator('.page-input')).toHaveValue('1'); // 페이지 재선택 없이 유지
  const firstTitle = await page.locator('.crop-list li a').last().textContent();
  expect(firstTitle).toContain(`${title} p.1 문제 1`);

  // 3. 정답 편집: 획 2개 → 서버 저장됨 → 게시
  await page.locator('.crop-list li a').last().click();
  await expect(page.getByText('정답 획')).toBeVisible();
  const live = page.locator('.ink-live');
  const box = (await live.boundingBox())!;
  for (const [fx1, fy1, fx2, fy2] of [
    [0.1, 0.4, 0.2, 0.8],
    [0.2, 0.4, 0.1, 0.8],
  ]) {
    await page.mouse.move(box.x + box.width * fx1!, box.y + box.height * fy1!);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * fx2!, box.y + box.height * fy2!, { steps: 10 });
    await page.mouse.up();
  }
  await expect(page.locator('.kv').first()).toContainText('2개');
  await expect(page.locator('.save-status')).toHaveAttribute('data-state', 'SERVER_SAVED');
  await page.getByRole('button', { name: '정답과 함께 게시' }).click();
  await expect(page.getByText('게시했습니다')).toBeVisible();
  await expect(page.getByRole('button', { name: '수정용 새 버전 만들기' })).toBeVisible();
  const editorUrl = page.url();

  // 4. 새 브라우저 컨텍스트(새 기기 가정)에서 로그인 → 서버에서 복원
  const ctx = await browser.newContext();
  const p2 = await ctx.newPage();
  await login(p2);
  await p2.goto('/teacher/blocks');
  await p2.getByPlaceholder('이름·교재 검색').fill(title);
  await expect(p2.locator('.block-card')).toHaveCount(3);
  await expect(p2.locator('.block-card', { hasText: '문제 1' })).toContainText('게시 v1');
  await p2.goto(editorUrl);
  await expect(p2.locator('.kv').first()).toContainText('2개');
  await expect(p2.locator('.kv').first()).toContainText('게시됨');
  await expect(p2.locator('.ink-bg')).toBeVisible();
  await ctx.close();
});
