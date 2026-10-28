import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Client, testApp } from '../helpers/app.js';
import { migratorClient, purgeAcademies } from '../helpers/db.js';
import { createAcademyFixture, type AcademyFixture } from '../helpers/fixtures.js';
import {
  createCrop,
  createTextbook,
  loginTeacher,
  publishedBlock,
  samplePdf,
  samplePng,
  strokeOps,
  uploadAsset,
} from '../helpers/content.js';

describe('교재·크롭·정답·게시 (PDF-05, BLK-01/02, 멱등성)', () => {
  const admin = migratorClient();
  const A = '0a000000-0000-4000-8000-00000000a201';
  const B = '0b000000-0000-4000-8000-00000000b201';
  let app: FastifyInstance;
  let fa: AcademyFixture;
  let fb: AcademyFixture;
  let ta: Client;
  let tb: Client;
  let versionId: string;
  let textbookId: string;

  beforeAll(async () => {
    await purgeAcademies(admin, [A, B]);
    fa = await createAcademyFixture(admin, { academyId: A, name: '학원A', slug: 'a-content' });
    fb = await createAcademyFixture(admin, { academyId: B, name: '학원B', slug: 'b-content' });
    app = await testApp();
    ta = new Client(app);
    tb = new Client(app);
    await loginTeacher(ta, fa);
    await loginTeacher(tb, fb);
    const t = await createTextbook(ta);
    versionId = t.versionId;
    textbookId = t.textbookId;
  });
  afterAll(async () => {
    await app.close();
    await purgeAcademies(admin, [A, B]);
    await admin.end();
  });

  it('교재 생성은 Idempotency-Key로 재전송 시 같은 결과, 다른 본문이면 409', async () => {
    const { assetId } = await uploadAsset(ta, 'TEXTBOOK_PDF', 'application/pdf', samplePdf());
    const key = randomUUID();
    const body = { title: '멱등 교재', pdfAssetId: assetId, pageCount: 3 };
    const r1 = await ta.call('POST', '/api/v1/textbooks', body, { 'idempotency-key': key });
    const r2 = await ta.call('POST', '/api/v1/textbooks', body, { 'idempotency-key': key });
    expect(r1.statusCode).toBe(201);
    expect(r2.statusCode).toBe(201);
    expect(r2.json().id).toBe(r1.json().id);
    const r3 = await ta.call(
      'POST',
      '/api/v1/textbooks',
      { ...body, title: '다른 제목' },
      { 'idempotency-key': key },
    );
    expect(r3.statusCode).toBe(409);
    expect(r3.json().code).toBe('IDEMPOTENCY_CONFLICT');
    // 같은 PDF를 다른 교재에 다시 연결할 수 없다
    const dupe = await ta.call('POST', '/api/v1/textbooks', { ...body, title: '중복' });
    expect(dupe.statusCode).toBe(400);
  });

  it('교재함은 학원별로 분리된다 (AUTH-01)', async () => {
    const mine = await ta.call('GET', '/api/v1/textbooks');
    expect(mine.json().textbooks.map((t: { id: string }) => t.id)).toContain(textbookId);
    const theirs = await tb.call('GET', '/api/v1/textbooks');
    expect(theirs.json().textbooks).toEqual([]);
    expect((await tb.call('GET', `/api/v1/textbooks/${textbookId}`)).statusCode).toBe(404);
    // B 교사가 A의 PDF asset으로 교재를 만들 수 없다
    const r = await tb.call('POST', `/api/v1/textbooks/${textbookId}/versions`, {
      pdfAssetId: randomUUID(),
      pageCount: 1,
    });
    expect(r.statusCode).toBe(404);
  });

  it('크롭 저장: 원본 연결·좌표·이미지 크기가 그대로 저장되고 정답 문서가 함께 생긴다', async () => {
    const r = await createCrop(ta, versionId, {
      pageIndex: 2,
      rotation: 90,
      rect: { x: 0.05, y: 0.5, width: 0.9, height: 0.25 },
      printedPageLabel: '13',
    });
    expect(r.statusCode, r.body).toBe(201);
    const dto = r.json();
    expect(dto).toMatchObject({
      kind: 'SINGLE_PROBLEM',
      status: 'DRAFT',
      version: 1,
      revision: 0,
      source: {
        textbookVersionId: versionId,
        pageIndex: 2,
        rotation: 90,
        rect: { x: 0.05, y: 0.5, width: 0.9, height: 0.25 },
        printedPageLabel: '13',
      },
    });
    expect(dto.units).toHaveLength(1);
    expect(dto.units[0]).toMatchObject({
      unitKind: 'PROBLEM',
      logicalWidth: 640,
      logicalHeight: 240,
      answerMode: 'HANDWRITTEN',
      answer: { status: 'EMPTY', hasStrokes: false },
    });
    expect(dto.units[0].answer.inkDocumentId).toBeTruthy();
    expect(dto.units[0].answer.layerId).toBeTruthy();
    expect(dto.source.stableProblemId).toBeTruthy();
  });

  it('크롭 검증: 페이지 범위 밖·사용된 이미지·타 학원 이미지·준비 안 된 이미지', async () => {
    const out = await createCrop(ta, versionId, { pageIndex: 3 });
    expect(out.statusCode).toBe(400);
    const first = await createCrop(ta, versionId);
    expect(first.statusCode).toBe(201);
    const usedAsset = first.json().units[0].backgroundAssetId;
    const reuse = await createCrop(ta, versionId, { cropAssetId: usedAsset });
    expect(reuse.statusCode).toBe(400);
    expect(reuse.json().message).toContain('이미 사용');
    // B 교사의 이미지로 A 교재를 크롭할 수 없고, B 교사는 A 교재 버전을 볼 수 없다
    const bAsset = await uploadAsset(tb, 'PROBLEM_CROP', 'image/png', samplePng());
    const cross = await createCrop(ta, versionId, { cropAssetId: bAsset.assetId });
    expect(cross.statusCode).toBe(404);
    const crossVersion = await createCrop(tb, versionId);
    expect(crossVersion.statusCode).toBe(404);
    // UPLOADING 상태 이미지
    const intent = await ta.call('POST', '/api/v1/assets/upload-intents', {
      kind: 'PROBLEM_CROP',
      mime: 'image/png',
      sizeBytes: 100,
    });
    const notReady = await createCrop(ta, versionId, { cropAssetId: intent.json().assetId });
    expect(notReady.statusCode).toBe(409);
    expect(notReady.json().code).toBe('FILE_NOT_READY');
  });

  it('PDF-05: 같은 페이지에서 10개 연속 크롭, 멱등 재전송은 새 블록을 만들지 않는다', async () => {
    const before = await admin.query(
      `SELECT count(*)::int AS n FROM block_templates WHERE academy_id = $1`,
      [A],
    );
    const ids = new Set<string>();
    for (let i = 0; i < 10; i++) {
      const key = randomUUID();
      const r = await createCrop(
        ta,
        versionId,
        {
          pageIndex: 1,
          title: `연속 ${i + 1}`,
          rect: { x: 0.1, y: 0.05 * i, width: 0.8, height: 0.04 },
        },
        { 'idempotency-key': key },
      );
      expect(r.statusCode, r.body).toBe(201);
      ids.add(r.json().id);
    }
    expect(ids.size).toBe(10);
    const after = await admin.query(
      `SELECT count(*)::int AS n FROM block_templates WHERE academy_id = $1`,
      [A],
    );
    expect(after.rows[0].n - before.rows[0].n).toBe(10);

    // 같은 본문·같은 키 재전송
    const { assetId } = await uploadAsset(ta, 'PROBLEM_CROP', 'image/png', samplePng());
    const body = {
      textbookVersionId: versionId,
      pageIndex: 1,
      rotation: 0,
      rect: { x: 0.1, y: 0.1, width: 0.5, height: 0.1 },
      viewportConvention: 'rotated-page-top-left',
      cropAssetId: assetId,
      imageWidth: 640,
      imageHeight: 240,
      title: '멱등',
    };
    const key = randomUUID();
    const a = await ta.call('POST', '/api/v1/blocks/crops', body, { 'idempotency-key': key });
    const b = await ta.call('POST', '/api/v1/blocks/crops', body, { 'idempotency-key': key });
    expect(a.statusCode).toBe(201);
    expect(b.statusCode).toBe(201);
    expect(b.json().id).toBe(a.json().id);
  });

  it('정답 ops: ACK·중복 제거·snapshot·answer 상태, 삭제하면 다시 EMPTY', async () => {
    const crop = await createCrop(ta, versionId, { title: '정답 테스트' });
    const dto = crop.json();
    const unit = dto.units[0];
    const docId = unit.answer.inkDocumentId;
    const clientId = randomUUID();
    const ops = strokeOps(3);
    const r1 = await ta.call('POST', `/api/v1/ink/${docId}/operations`, {
      layerId: unit.answer.layerId,
      clientId,
      operations: ops,
    });
    expect(r1.statusCode, r1.body).toBe(200);
    expect(r1.json()).toMatchObject({
      accepted: ops.map((o) => o.operationId),
      duplicates: [],
      serverSeq: 3,
    });
    expect(r1.json().committedAt).toBeTruthy();

    // 재전송(ACK 유실 가정): 중복으로 보고하고 seq는 그대로
    const r2 = await ta.call('POST', `/api/v1/ink/${docId}/operations`, {
      layerId: unit.answer.layerId,
      clientId,
      operations: ops,
    });
    expect(r2.json()).toMatchObject({ accepted: [], serverSeq: 3 });
    expect(r2.json().duplicates).toHaveLength(3);

    const snap = await ta.call('GET', `/api/v1/ink/${docId}/snapshot?afterSeq=1`);
    expect(snap.statusCode).toBe(200);
    expect(snap.json().operations.map((o: { serverSeq: number }) => o.serverSeq)).toEqual([2, 3]);
    expect(snap.json()).toMatchObject({ latestSeq: 3, writable: true, logicalWidth: 640 });

    const v = await ta.call('GET', `/api/v1/block-versions/${dto.id}`);
    expect(v.json().units[0].answer).toMatchObject({ status: 'DRAFT', hasStrokes: true });

    // 획 전부 삭제 → EMPTY (원본 op는 보존)
    const dels = ops.map((o, i) => ({
      type: 'STROKE_DELETE',
      operationId: randomUUID(),
      clientSeq: 10 + i,
      strokeId: o.strokeId,
      payload: {},
    }));
    await ta.call('POST', `/api/v1/ink/${docId}/operations`, {
      layerId: unit.answer.layerId,
      clientId,
      operations: dels,
    });
    const v2 = await ta.call('GET', `/api/v1/block-versions/${dto.id}`);
    expect(v2.json().units[0].answer).toMatchObject({ status: 'EMPTY', hasStrokes: false });
    const rows = await admin.query(
      `SELECT count(*)::int AS n FROM ink_operations WHERE document_id = $1`,
      [docId],
    );
    expect(rows.rows[0].n).toBe(6);

    // 타 학원 교사는 문서를 볼 수도 쓸 수도 없다
    expect((await tb.call('GET', `/api/v1/ink/${docId}/snapshot`)).statusCode).toBe(404);
    const w = await tb.call('POST', `/api/v1/ink/${docId}/operations`, {
      layerId: unit.answer.layerId,
      clientId,
      operations: strokeOps(1),
    });
    expect(w.statusCode).toBe(404);
  });

  it('BLK-01: 정답 없는 초안은 저장되지만 게시는 차단, "강사 직접 확인"이면 게시 가능', async () => {
    const crop = await createCrop(ta, versionId, { title: '정답 없음' });
    const dto = crop.json();
    const blocked = await ta.call('POST', `/api/v1/block-versions/${dto.id}/publish`, {
      expectedRevision: dto.revision,
    });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().code).toBe('INVALID_TRANSITION');
    expect(blocked.json().details.missingAnswerUnitIds).toEqual([dto.units[0].id]);

    const mode = await ta.call(
      'PUT',
      `/api/v1/block-versions/${dto.id}/units/${dto.units[0].id}/answer`,
      { mode: 'TEACHER_DIRECT' },
    );
    expect(mode.statusCode, mode.body).toBe(200);
    expect(mode.json().answerMode).toBe('TEACHER_DIRECT');
    const stale = await ta.call('POST', `/api/v1/block-versions/${dto.id}/publish`, {
      expectedRevision: dto.revision,
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().code).toBe('REVISION_CONFLICT');
    const cur = await ta.call('GET', `/api/v1/block-versions/${dto.id}`);
    const pub = await ta.call('POST', `/api/v1/block-versions/${dto.id}/publish`, {
      expectedRevision: cur.json().revision,
    });
    expect(pub.statusCode, pub.body).toBe(200);
    expect(pub.json()).toMatchObject({ status: 'PUBLISHED' });
    expect(pub.json().publishedAt).toBeTruthy();
  });

  it('게시: answer_version 고정, 게시 후 획 추가·제목 수정 차단, 교재 버전 불변', async () => {
    const pub = await publishedBlock(ta, versionId, '게시 테스트');
    const unit = pub.units[0]!;
    const row = await admin.query(
      `SELECT ak.status, ak.answer_version, d.latest_seq FROM answer_keys ak JOIN ink_documents d ON d.id = ak.ink_document_id WHERE ak.unit_id = $1`,
      [unit.id],
    );
    expect(row.rows[0].status).toBe('FIXED');
    expect(Number(row.rows[0].answer_version)).toBe(Number(row.rows[0].latest_seq));
    expect(Number(row.rows[0].answer_version)).toBe(2);

    const more = await ta.call('POST', `/api/v1/ink/${unit.answer.inkDocumentId}/operations`, {
      layerId: (await ta.call('GET', `/api/v1/ink/${unit.answer.inkDocumentId}/snapshot`)).json()
        .layers[0].id,
      clientId: randomUUID(),
      operations: strokeOps(1, 50),
    });
    expect(more.statusCode).toBe(409);
    const rename = await ta.call('PATCH', `/api/v1/block-versions/${pub.id}`, {
      title: 'x',
      expectedRevision: 99,
    });
    expect(rename.statusCode).toBe(409);
    const tv = await admin.query(`SELECT immutable_at FROM textbook_versions WHERE id = $1`, [
      versionId,
    ]);
    expect(tv.rows[0].immutable_at).not.toBeNull();
  });

  it('BLK-02: 게시 버전 수정은 새 초안 버전, 기존 버전과 정답은 그대로', async () => {
    const pub = await publishedBlock(ta, versionId, '수정 테스트');
    const rev = await ta.call('POST', `/api/v1/block-versions/${pub.id}/revise`);
    expect(rev.statusCode, rev.body).toBe(201);
    const draft = rev.json();
    expect(draft).toMatchObject({ templateId: expect.any(String), version: 2, status: 'DRAFT' });
    expect(draft.units[0].answer).toMatchObject({ status: 'DRAFT', hasStrokes: true });
    expect(draft.units[0].answer.inkDocumentId).not.toBe(pub.units[0]!.answer.inkDocumentId);
    const copied = await ta.call(
      'GET',
      `/api/v1/ink/${draft.units[0].answer.inkDocumentId}/snapshot`,
    );
    expect(copied.json().operations).toHaveLength(2);
    expect(copied.json().writable).toBe(true);
    const orig = await ta.call('GET', `/api/v1/block-versions/${pub.id}`);
    expect(orig.json().status).toBe('PUBLISHED');
    expect(orig.json().otherVersions).toEqual([{ id: draft.id, version: 2, status: 'DRAFT' }]);
    // 두 번째 revise는 기존 초안을 돌려준다
    const again = await ta.call('POST', `/api/v1/block-versions/${pub.id}/revise`);
    expect(again.statusCode).toBe(200);
    expect(again.json().id).toBe(draft.id);
  });

  it('보관함 목록·필터, 타 학원 접근 차단', async () => {
    const all = await ta.call('GET', '/api/v1/blocks');
    expect(all.statusCode).toBe(200);
    expect(all.json().blocks.length).toBeGreaterThan(10);
    const drafts = await ta.call('GET', '/api/v1/blocks?status=DRAFT');
    expect(
      drafts
        .json()
        .blocks.every(
          (b: { latestVersion: { status: string } }) => b.latestVersion.status === 'DRAFT',
        ),
    ).toBe(true);
    const q = await ta.call('GET', '/api/v1/blocks?q=%EC%97%B0%EC%86%8D'); // '연속'
    expect(q.json().blocks).toHaveLength(10);
    const byBook = await ta.call('GET', `/api/v1/blocks?textbookId=${textbookId}`);
    expect(byBook.json().blocks.length).toBe(all.json().blocks.length);
    const item = q.json().blocks[0];
    expect(item).toMatchObject({
      kind: 'SINGLE_PROBLEM',
      source: { textbookId, pageIndex: 1 },
      answerSummary: { total: 1 },
    });
    expect(item.thumbnailAssetId).toBeTruthy();

    expect((await tb.call('GET', '/api/v1/blocks')).json().blocks).toEqual([]);
    expect(
      (await tb.call('GET', `/api/v1/block-versions/${item.latestVersion.id}`)).statusCode,
    ).toBe(404);
    expect(
      (
        await tb.call('POST', `/api/v1/block-versions/${item.latestVersion.id}/publish`, {
          expectedRevision: 0,
        })
      ).statusCode,
    ).toBe(404);
  });
});
