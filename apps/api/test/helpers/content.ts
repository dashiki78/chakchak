import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { expect } from 'vitest';
import type { Client } from './app.js';
import { buildSamplePdf, SAMPLE_TEXTBOOK_PAGES } from '../../src/dev/sample-pdf.js';
import { placeholderPng } from '../../src/dev/png.js';
import { hashPassword } from '../../src/auth/password.js';
import type { FastifyInstance } from 'fastify';
import { Client as HttpClient } from './app.js';

export const samplePdf = () => buildSamplePdf(SAMPLE_TEXTBOOK_PAGES);
export const samplePng = (w = 640, h = 240) => placeholderPng(w, h);

/** 업로드 의도 → presigned PUT(실제 저장소) → complete. READY asset ID를 돌려준다. */
export async function uploadAsset(
  c: Client,
  kind: 'TEXTBOOK_PDF' | 'PROBLEM_CROP' | 'ANSWER_IMAGE' | 'VIDEO',
  mime: string,
  bytes: Buffer,
  opts: { expectStatus?: 'READY' | 'FAILED'; declaredSize?: number } = {},
): Promise<{ assetId: string; status: string; failureReason: string | null }> {
  const intent = await c.call('POST', '/api/v1/assets/upload-intents', {
    kind,
    mime,
    sizeBytes: opts.declaredSize ?? bytes.length,
    filename: `sample.${mime.split('/')[1]}`,
  });
  expect(intent.statusCode, intent.body).toBe(201);
  const { assetId, uploadUrl, headers } = intent.json();
  const put = await fetch(uploadUrl, { method: 'PUT', headers, body: new Uint8Array(bytes) });
  expect(put.status).toBe(200);
  const done = await c.call('POST', `/api/v1/assets/${assetId}/complete`);
  expect(done.statusCode, done.body).toBe(200);
  const dto = done.json();
  expect(dto.status).toBe(opts.expectStatus ?? 'READY');
  return { assetId, status: dto.status, failureReason: dto.failureReason };
}

export async function createTextbook(
  c: Client,
  title = '예시 교재',
  pageCount = SAMPLE_TEXTBOOK_PAGES.length,
) {
  const { assetId } = await uploadAsset(c, 'TEXTBOOK_PDF', 'application/pdf', samplePdf());
  const r = await c.call(
    'POST',
    '/api/v1/textbooks',
    { title, grade: '중1', pdfAssetId: assetId, pageCount },
    { 'idempotency-key': randomUUID() },
  );
  expect(r.statusCode, r.body).toBe(201);
  const dto = r.json();
  return {
    textbookId: dto.id as string,
    versionId: dto.versions[0].id as string,
    pdfAssetId: assetId,
  };
}

export async function createCrop(
  c: Client,
  versionId: string,
  overrides: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) {
  const { assetId } = await uploadAsset(c, 'PROBLEM_CROP', 'image/png', samplePng());
  return c.call(
    'POST',
    '/api/v1/blocks/crops',
    {
      textbookVersionId: versionId,
      pageIndex: 0,
      rotation: 0,
      rect: { x: 0.1, y: 0.2, width: 0.8, height: 0.12 },
      viewportConvention: 'rotated-page-top-left',
      cropAssetId: assetId,
      imageWidth: 640,
      imageHeight: 240,
      title: '확인문제 1',
      ...overrides,
    },
    headers,
  );
}

export function strokeOps(n = 1, clientSeqStart = 1) {
  const ops = [];
  for (let i = 0; i < n; i++) {
    ops.push({
      type: 'STROKE_ADD',
      operationId: randomUUID(),
      clientSeq: clientSeqStart + i,
      strokeId: randomUUID(),
      payload: {
        style: { tool: 'PEN', color: '#172b35', width: 3 },
        points: [
          { x: 10 + i, y: 10 },
          { x: 100 + i, y: 50 },
        ],
        complete: true,
      },
    });
  }
  return ops;
}

/** 정답 획을 쓰고 게시까지 마친 블록 버전을 만든다. */
export async function publishedBlock(c: Client, versionId: string, title = '게시된 문제') {
  const crop = await createCrop(c, versionId, { title });
  expect(crop.statusCode, crop.body).toBe(201);
  const dto = crop.json();
  const unit = dto.units[0];
  const ops = await c.call('POST', `/api/v1/ink/${unit.answer.inkDocumentId}/operations`, {
    layerId: unit.answer.layerId,
    clientId: randomUUID(),
    operations: strokeOps(2),
  });
  expect(ops.statusCode, ops.body).toBe(200);
  const after = await c.call('GET', `/api/v1/block-versions/${dto.id}`);
  const pub = await c.call('POST', `/api/v1/block-versions/${dto.id}/publish`, {
    expectedRevision: after.json().revision,
  });
  expect(pub.statusCode, pub.body).toBe(200);
  return pub.json() as { id: string; units: { id: string; answer: { inkDocumentId: string } }[] };
}

/** 수업 fixture: 반·수업·참여 학생. 시드와 같은 구조. */
export async function createSessionFixture(
  admin: pg.Pool,
  opts: { academyId: string; teacherMembershipId: string; studentIds: string[] },
): Promise<{ classId: string; sessionId: string }> {
  const cls = await admin.query<{ id: string }>(
    `INSERT INTO classes (academy_id, name) VALUES ($1, '테스트반') RETURNING id`,
    [opts.academyId],
  );
  const classId = cls.rows[0]!.id;
  await admin.query(
    `INSERT INTO class_teachers (academy_id, class_id, membership_id) VALUES ($1, $2, $3)`,
    [opts.academyId, classId, opts.teacherMembershipId],
  );
  const s = await admin.query<{ id: string }>(
    `INSERT INTO lesson_sessions (academy_id, class_id, teacher_membership_id, local_date, starts_at)
     VALUES ($1, $2, $3, current_date, now()) RETURNING id`,
    [opts.academyId, classId, opts.teacherMembershipId],
  );
  const sessionId = s.rows[0]!.id;
  for (const sid of opts.studentIds) {
    await admin.query(
      `INSERT INTO class_enrollments (academy_id, class_id, student_id) VALUES ($1, $2, $3)`,
      [opts.academyId, classId, sid],
    );
    await admin.query(
      `INSERT INTO session_students (academy_id, session_id, student_id) VALUES ($1, $2, $3)`,
      [opts.academyId, sessionId, sid],
    );
  }
  return { classId, sessionId };
}

export async function loginTeacher(c: Client, f: { teacher: { email: string; password: string } }) {
  const r = await c.call('POST', '/api/v1/auth/login', {
    email: f.teacher.email,
    password: f.teacher.password,
  });
  expect(r.statusCode).toBe(200);
}

/** 기기 계정을 만들고 로그인한 뒤 학생을 할당한 '태블릿' 클라이언트 (ADR-006). 기존 할당은 해제한다. */
export async function studentClient(
  app: FastifyInstance,
  admin: pg.Pool,
  f: { academyId: string; teacher: { membershipId: string }; students: { id: string }[] },
  idx: number,
  password = 'device-pass-1234',
): Promise<HttpClient> {
  const loginId = `dev-${f.academyId.slice(-4)}-${idx}-${Date.now().toString(36)}`;
  const hash = await hashPassword(password);
  const d = await admin.query<{ id: string }>(
    `INSERT INTO devices (academy_id, name, login_id, password_hash, created_by_membership_id)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [f.academyId, loginId, loginId, hash, f.teacher.membershipId],
  );
  const studentId = f.students[idx]!.id;
  await admin.query(
    `UPDATE device_assignments SET released_at = now(), release_reason = 'REASSIGNED' WHERE released_at IS NULL AND (student_id = $1 OR device_id = $2)`,
    [studentId, d.rows[0]!.id],
  );
  await admin.query(
    `INSERT INTO device_assignments (academy_id, device_id, student_id, assigned_by_membership_id) VALUES ($1, $2, $3, $4)`,
    [f.academyId, d.rows[0]!.id, studentId, f.teacher.membershipId],
  );
  const c = new HttpClient(app);
  const r = await c.call('POST', '/api/v1/auth/device-login', { loginId, password });
  expect(r.statusCode, r.body).toBe(200);
  expect(r.json().principal.kind).toBe('STUDENT');
  return c;
}
