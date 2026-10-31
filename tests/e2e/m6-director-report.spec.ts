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
  PASSWORD,
} from './helpers.js';

/**
 * M6 종단 흐름 (01 R07, 03 §9, REPORT-01): 원장 PC가 관제에서 진행 수업·학생 활동·질문 대기를 보고 ‘지원 필요’를 보내면
 * 강사 라이브에 바로 나타나고 강사의 확인 응답이 관제에 보인다. 원장은 학생 풀이를 읽기 전용으로 본다.
 * 수업 기록에서 미해결 질문이 그대로 남고, 강사가 요약(RPM 숙제·다음 시작점)을 확정한다.
 * 준비물: docker compose + db:seed(오늘 수업, tablet-6, 원장 director-a@chakchak.local).
 */
const DEVICE = 'tablet-6';
const PUSH_MS = 6_000;
const DIRECTOR = { email: 'director-a@chakchak.local', password: PASSWORD };

async function drawStroke(target: Locator, from: [number, number], to: [number, number]) {
  const page = target.page();
  await target.scrollIntoViewIfNeeded();
  const box = (await target.boundingBox())!;
  await page.mouse.move(box.x + box.width * from[0], box.y + box.height * from[1]);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * to[0], box.y + box.height * to[1], { steps: 10 });
  await page.mouse.up();
}

test('원장 관제 → 지원 필요 → 강사 확인 응답 → 읽기 전용 풀이 → 수업 기록 요약 확정', async ({
  page,
  browser,
  request,
}) => {
  await loginTeacherApi(request);
  const fx = await createFixtureStudent(request, DEVICE, '관제학생');
  const stamp = Date.now() % 100000;
  const { ids } = await publishedProblemBlocks(request, [`관제문제${stamp}`]);
  const tabletCtx = await browser.newContext();
  const directorCtx = await browser.newContext();
  try {
    const session = await (await request.get(`${API}/sessions/${fx.sessionId}`)).json();
    const planId = session.students.find((s: { studentId: string }) => s.studentId === fx.studentId)
      .plan.id;
    const put = await request.put(`${API}/plans/${planId}`, {
      headers: H,
      data: {
        expectedRevision: 0,
        requiredGoal: '관제문제 완료',
        blocks: [{ blockVersionId: ids[0] }],
      },
    });
    expect(put.ok(), await put.text()).toBeTruthy();
    const pub = await request.post(`${API}/plans/${planId}/publish`, {
      headers: { ...H, 'Idempotency-Key': crypto.randomUUID() },
      data: { expectedRevision: (await put.json()).revision },
    });
    expect(pub.ok(), await pub.text()).toBeTruthy();
    const start = await request.post(`${API}/sessions/${fx.sessionId}/start`, { headers: H });
    expect(start.ok(), await start.text()).toBeTruthy();

    // 강사 라이브
    await loginTeacherPage(page);
    await page.goto(`/teacher/sessions/${fx.sessionId}/live`);
    await expect(page.locator('[data-rt="OPEN"]').first()).toBeVisible({ timeout: 10_000 });

    // 학생: 인 → 한 획 → ✋
    const tablet = await tabletCtx.newPage();
    await loginTabletPage(tablet, DEVICE);
    await assignDevice(request, fx.deviceId, fx.studentId, fx.sessionId);
    const canvas = tablet.locator('.ink-live');
    await expect(canvas).toBeVisible({ timeout: PUSH_MS });
    await drawStroke(canvas, [0.1, 0.2], [0.3, 0.6]);
    await expect(tablet.locator('.save-status')).toHaveAttribute('data-state', 'SERVER_SAVED');
    await tablet.getByRole('button', { name: '✋ 선생님' }).click();

    // 원장 PC: 관제 로그인 → 수업·학생·질문 대기·필수 목표
    const director = await directorCtx.newPage();
    await director.goto('/login');
    await director.getByPlaceholder('이메일').fill(DIRECTOR.email);
    await director.getByPlaceholder('비밀번호', { exact: true }).fill(DIRECTOR.password);
    await director.getByRole('button', { name: '로그인', exact: true }).click();
    await expect(director).toHaveURL(/\/director\/live/);
    const sess = director.locator(`.director-session[data-session="${fx.sessionId}"]`);
    await expect(sess).toBeVisible({ timeout: 10_000 });
    await expect(sess).toContainText('진행 중');
    const row = sess.locator(`tr[data-student="${fx.studentId}"]`);
    await expect(row).toContainText(`관제문제${stamp}`);
    await expect(row).toContainText('목표: 관제문제 완료');
    await expect(row.locator('[data-connection="ONLINE"]')).toBeVisible({ timeout: PUSH_MS });
    await expect(row).toContainText('질문', { timeout: PUSH_MS });

    // 읽기 전용 풀이 + 지원 필요 표시
    await row.click();
    await expect(director.locator('.director-side .live-ink')).toHaveAttribute(
      'data-strokes',
      '1',
      {
        timeout: 10_000,
      },
    );
    await expect(director.locator('.director-side .ink-live')).toHaveAttribute('data-tool', 'none');
    await director.getByLabel('지원 메모').fill('질문 오래 기다려요');
    await director.getByRole('button', { name: '지원 필요 표시' }).click();
    await expect(sess.locator('.support-list [data-support="OPEN"]')).toContainText(
      '질문 오래 기다려요',
    );
    await director.screenshot({ path: 'tests/e2e/.results/m6-director.png', fullPage: true });

    // 강사 라이브에 즉시 → 확인 응답 → 관제에 ‘강사 확인’
    const bar = page.locator('.support-bar[data-support="OPEN"]');
    await expect(bar).toBeVisible({ timeout: PUSH_MS });
    await expect(bar).toContainText('질문 오래 기다려요');
    await bar.getByRole('button', { name: '확인 응답' }).click();
    await expect(bar).toBeHidden({ timeout: PUSH_MS });
    await expect(sess.locator('.support-list [data-support="ACK"]')).toContainText('확인했습니다', {
      timeout: PUSH_MS,
    });

    // 수업 기록 (종료 전에도 볼 수 있다. 종료가 미해결을 해결로 바꾸지 않는 것은 통합 테스트 REPORT-01에서 확인):
    // 미해결 질문 그대로, 요약 확정. 시드의 오늘 수업은 다른 스펙이 공유하므로 여기서 종료하지 않는다
    await page.goto(`/teacher/sessions/${fx.sessionId}/report`);
    const st = page.locator(`.report-student[data-student="${fx.studentId}"]`);
    await expect(st).toBeVisible({ timeout: 10_000 });
    await expect(st).toContainText('미해결 요청 1건 (이월)');
    await expect(st).toContainText('요약 없음');
    await st.getByRole('button', { name: '상세' }).click();
    await expect(st.locator('.report-table')).toContainText(`관제문제${stamp}`);
    await st.getByPlaceholder('예: RPM 3-2 홀수').fill(`RPM ${stamp} 홀수`);
    await expect(st.getByPlaceholder('다음 수업에서 시작할 블록·단위')).toHaveValue(
      new RegExp(`관제문제${stamp}`),
    ); // 서버 제안
    await st.getByRole('button', { name: '저장하고 확정' }).click();
    await expect(st).toContainText('확정 ·', { timeout: 10_000 });
    await expect(page.getByText(/요약을 확정했습니다/)).toBeVisible();
    await page.reload();
    const st2 = page.locator(`.report-student[data-student="${fx.studentId}"]`);
    await expect(st2.getByPlaceholder('예: RPM 3-2 홀수')).toHaveValue(`RPM ${stamp} 홀수`);
    await expect(st2).toContainText('확정 ·');
    await page.screenshot({ path: 'tests/e2e/.results/m6-report.png', fullPage: true });

    await releaseDevice(request, fx.deviceId);
    await expect(tablet.locator('.waiting-panel')).toBeVisible({ timeout: PUSH_MS });
  } finally {
    await directorCtx.close();
    await tabletCtx.close();
    await fx.cleanup();
  }
});
