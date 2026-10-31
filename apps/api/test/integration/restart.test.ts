import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, testApp } from '../helpers/app.js';
import { migratorClient, purgeAcademies } from '../helpers/db.js';
import { createAcademyFixture, type AcademyFixture } from '../helpers/fixtures.js';
import { createTextbook, loginTeacher, publishedBlock } from '../helpers/content.js';

describe('서버 재시작 후 블록·정답 복원 (M1 1-9, SYNC-04 선행)', () => {
  const admin = migratorClient();
  const A = '0a000000-0000-4000-8000-00000000a401';
  let fa: AcademyFixture;

  beforeAll(async () => {
    await purgeAcademies(admin, [A]);
    fa = await createAcademyFixture(admin, { academyId: A, name: '학원A', slug: 'a-restart' });
  });
  afterAll(async () => {
    await purgeAcademies(admin, [A]);
    await admin.end();
  });

  it('첫 프로세스에서 만든 교재·블록·정답 ops를 새 프로세스(새 풀)에서 그대로 읽는다', async () => {
    const app1 = await testApp();
    const c1 = new Client(app1);
    await loginTeacher(c1, fa);
    const t = await createTextbook(c1, '재시작 교재');
    const pub = await publishedBlock(c1, t.versionId, '재시작 문제');
    const before = (await c1.call('GET', `/api/v1/block-versions/${pub.id}`)).json();
    const snapBefore = (
      await c1.call('GET', `/api/v1/ink/${pub.units[0]!.answer.inkDocumentId}/snapshot`)
    ).json();
    await app1.close(); // 풀 종료 = 프로세스 종료와 동일한 메모리 상태 소실

    const app2 = await testApp();
    const c2 = new Client(app2);
    await loginTeacher(c2, fa); // 새 로그인(새 세션)
    const after = (await c2.call('GET', `/api/v1/block-versions/${pub.id}`)).json();
    const snapAfter = (
      await c2.call('GET', `/api/v1/ink/${pub.units[0]!.answer.inkDocumentId}/snapshot`)
    ).json();
    expect(after).toEqual(before);
    // 작성 lease는 세션(기기) 단위라 새 로그인에서는 heldByMe가 false다. 문서 내용은 같아야 한다
    const { lease: leaseBefore, ...docBefore } = snapBefore;
    const { lease: leaseAfter, ...docAfter } = snapAfter;
    expect(docAfter).toEqual(docBefore);
    expect(leaseBefore.heldByMe).toBe(true);
    expect(leaseAfter).toMatchObject({ heldByMe: false, leaseId: leaseBefore.leaseId });
    expect(snapAfter.operations).toHaveLength(2);
    const books = (await c2.call('GET', '/api/v1/textbooks')).json().textbooks;
    expect(books.map((b: { id: string }) => b.id)).toContain(t.textbookId);
    // 이미지 파일도 저장소에서 다시 받을 수 있다
    const acc = await c2.call('GET', `/api/v1/assets/${after.units[0].backgroundAssetId}/access`);
    expect(acc.statusCode).toBe(200);
    expect((await fetch(acc.json().url)).status).toBe(200);
    await app2.close();
  });
});
