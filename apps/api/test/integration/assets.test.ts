import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Client, testApp } from '../helpers/app.js';
import { migratorClient, purgeAcademies } from '../helpers/db.js';
import { createAcademyFixture, type AcademyFixture } from '../helpers/fixtures.js';
import {
  loginTeacher,
  samplePdf,
  samplePng,
  studentClient,
  uploadAsset,
} from '../helpers/content.js';

describe('assets: 업로드 의도·검증·접근 (PDF-06, AUTH-01 일부)', () => {
  const admin = migratorClient();
  const A = '0a000000-0000-4000-8000-00000000a101';
  const B = '0b000000-0000-4000-8000-00000000b101';
  let app: FastifyInstance;
  let fa: AcademyFixture;
  let fb: AcademyFixture;
  let ta: Client;
  let tb: Client;

  beforeAll(async () => {
    await purgeAcademies(admin, [A, B]);
    fa = await createAcademyFixture(admin, { academyId: A, name: '학원A', slug: 'a-assets' });
    fb = await createAcademyFixture(admin, { academyId: B, name: '학원B', slug: 'b-assets' });
    app = await testApp();
    ta = new Client(app);
    tb = new Client(app);
    await loginTeacher(ta, fa);
    await loginTeacher(tb, fb);
  });
  afterAll(async () => {
    await app.close();
    await purgeAcademies(admin, [A, B]);
    await admin.end();
  });

  it('80MB 초과 PDF는 413 PAYLOAD_TOO_LARGE, 잘못된 MIME은 400', async () => {
    const big = await ta.call('POST', '/api/v1/assets/upload-intents', {
      kind: 'TEXTBOOK_PDF',
      mime: 'application/pdf',
      sizeBytes: 81 * 1024 * 1024,
    });
    expect(big.statusCode).toBe(413);
    expect(big.json().code).toBe('PAYLOAD_TOO_LARGE');
    const bad = await ta.call('POST', '/api/v1/assets/upload-intents', {
      kind: 'TEXTBOOK_PDF',
      mime: 'image/png',
      sizeBytes: 1000,
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().code).toBe('VALIDATION_FAILED');
  });

  it('PDF 업로드 → complete → READY, sha256 기록', async () => {
    const pdf = samplePdf();
    const { assetId } = await uploadAsset(ta, 'TEXTBOOK_PDF', 'application/pdf', pdf);
    const row = await admin.query(`SELECT sha256, status, size_bytes FROM assets WHERE id = $1`, [
      assetId,
    ]);
    expect(row.rows[0].status).toBe('READY');
    expect(row.rows[0].sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(Number(row.rows[0].size_bytes)).toBe(pdf.length);
    // 재호출은 같은 상태를 돌려준다
    const again = await ta.call('POST', `/api/v1/assets/${assetId}/complete`);
    expect(again.json().status).toBe('READY');
  });

  it('업로드 전에 complete를 부르면 409 FILE_NOT_READY (재시도 가능)', async () => {
    const intent = await ta.call('POST', '/api/v1/assets/upload-intents', {
      kind: 'PROBLEM_CROP',
      mime: 'image/png',
      sizeBytes: 100,
    });
    const r = await ta.call('POST', `/api/v1/assets/${intent.json().assetId}/complete`);
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ code: 'FILE_NOT_READY', retryable: true });
  });

  it('PDF라고 신고했지만 내용이 다르면 FAILED, 크기가 다르면 FAILED (손상 파일, 기존 자료 영향 없음)', async () => {
    const fake = await uploadAsset(ta, 'TEXTBOOK_PDF', 'application/pdf', samplePng(), {
      expectStatus: 'FAILED',
    });
    expect(fake.failureReason).toContain('형식');
    const png = samplePng();
    const short = await uploadAsset(ta, 'PROBLEM_CROP', 'image/png', png, {
      expectStatus: 'FAILED',
      declaredSize: png.length + 10,
    });
    expect(short.failureReason).toContain('크기');
    // FAILED 자산은 access 불가
    const acc = await ta.call('GET', `/api/v1/assets/${fake.assetId}/access`);
    expect(acc.statusCode).toBe(404);
  });

  it('클라이언트 렌더 실패(암호 PDF) 신고 → FAILED', async () => {
    const { assetId } = await uploadAsset(ta, 'TEXTBOOK_PDF', 'application/pdf', samplePdf());
    const r = await ta.call('POST', `/api/v1/assets/${assetId}/fail`, {
      reason: '암호로 보호된 PDF',
    });
    expect(r.statusCode).toBe(200);
    expect(r.json().status).toBe('FAILED');
    expect(r.json().failureReason).toContain('암호');
  });

  it('access: 소유 학원 교사는 2분 URL로 실제 다운로드, 타 학원 교사는 404 (AUTH-01)', async () => {
    const pdf = samplePdf();
    const { assetId } = await uploadAsset(ta, 'TEXTBOOK_PDF', 'application/pdf', pdf);
    const ok = await ta.call('GET', `/api/v1/assets/${assetId}/access`);
    expect(ok.statusCode).toBe(200);
    const { url, expiresAt } = ok.json();
    expect(new Date(expiresAt).getTime() - Date.now()).toBeLessThanOrEqual(2 * 60 * 1000 + 1000);
    const got = await fetch(url);
    expect(got.status).toBe(200);
    expect(Buffer.from(await got.arrayBuffer()).equals(pdf)).toBe(true);

    expect((await tb.call('GET', `/api/v1/assets/${assetId}/access`)).statusCode).toBe(404);
    expect((await tb.call('GET', `/api/v1/assets/${assetId}`)).statusCode).toBe(404);
    expect((await tb.call('POST', `/api/v1/assets/${assetId}/complete`)).statusCode).toBe(404);
  });

  it('학생은 원본 PDF에 접근할 수 없고, 배정되지 않은 크롭 이미지도 볼 수 없다', async () => {
    const { assetId: pdfId } = await uploadAsset(
      ta,
      'TEXTBOOK_PDF',
      'application/pdf',
      samplePdf(),
    );
    const { assetId: cropId } = await uploadAsset(ta, 'PROBLEM_CROP', 'image/png', samplePng());
    const s = await studentClient(app, admin, fa, 0);
    expect((await s.call('GET', `/api/v1/assets/${pdfId}/access`)).statusCode).toBe(404);
    expect((await s.call('GET', `/api/v1/assets/${cropId}/access`)).statusCode).toBe(404);
    // 학생은 업로드 의도를 만들 수 없다
    const intent = await s.call('POST', '/api/v1/assets/upload-intents', {
      kind: 'PROBLEM_CROP',
      mime: 'image/png',
      sizeBytes: 10,
    });
    expect(intent.statusCode).toBe(401);
  });
});
