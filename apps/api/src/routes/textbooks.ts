import type { FastifyInstance } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import {
  AddTextbookVersionRequest,
  CreateTextbookRequest,
  type AssetStatus,
  type TextbookDto,
} from '@chakchak/contracts';
import { requireMember } from '../auth/plugin.js';
import { tenantOf, type MemberPrincipal } from '../auth/principal.js';
import { withTenantTx } from '../db/tenant.js';
import { AppError, errors } from '../errors.js';
import { audit } from '../lib/audit.js';
import { idempotencyKeyOf, runIdempotent } from '../lib/idempotency.js';

const idParam = z.object({ id: z.uuid() });

interface TextbookRow {
  id: string;
  title: string;
  grade: string | null;
  subject: string | null;
  edition_label: string | null;
  created_at: Date;
  versions: {
    id: string;
    version: number;
    page_count: number | null;
    pdf_asset_id: string;
    pdf_asset_status: AssetStatus;
    crop_count: number;
    created_at: string;
  }[];
}

export async function loadTextbooks(client: PoolClient, id?: string): Promise<TextbookDto[]> {
  const r = await client.query<TextbookRow>(
    `SELECT t.id, t.title, t.grade, t.subject, t.edition_label, t.created_at,
            COALESCE((
              SELECT json_agg(json_build_object(
                       'id', tv.id, 'version', tv.version, 'page_count', tv.page_count,
                       'pdf_asset_id', tv.source_pdf_asset_id, 'pdf_asset_status', a.status,
                       'crop_count', (SELECT count(*) FROM problem_sources ps WHERE ps.textbook_version_id = tv.id),
                       'created_at', tv.created_at) ORDER BY tv.version DESC)
                FROM textbook_versions tv JOIN assets a ON a.id = tv.source_pdf_asset_id
               WHERE tv.textbook_id = t.id), '[]'::json) AS versions
       FROM textbooks t
      WHERE t.archived_at IS NULL AND ($1::uuid IS NULL OR t.id = $1)
      ORDER BY t.created_at DESC`,
    [id ?? null],
  );
  return r.rows.map((t) => ({
    id: t.id,
    title: t.title,
    grade: t.grade,
    subject: t.subject,
    editionLabel: t.edition_label,
    createdAt: t.created_at.toISOString(),
    versions: t.versions.map((v) => ({
      id: v.id,
      version: v.version,
      pageCount: v.page_count,
      pdfAssetId: v.pdf_asset_id,
      pdfAssetStatus: v.pdf_asset_status,
      cropCount: Number(v.crop_count),
      createdAt: new Date(v.created_at).toISOString(),
    })),
  }));
}

/** PDF asset이 이 학원의 READY TEXTBOOK_PDF이고 아직 어떤 교재 버전에도 연결되지 않았는지 확인한다. */
async function assertFreshPdf(client: PoolClient, assetId: string): Promise<void> {
  const a = await client.query<{ status: AssetStatus; kind: string }>(
    `SELECT status, kind FROM assets WHERE id = $1 AND kind = 'TEXTBOOK_PDF' FOR UPDATE`,
    [assetId],
  );
  const row = a.rows[0];
  if (!row) throw errors.notFound('업로드한 PDF를 찾을 수 없습니다.');
  if (row.status !== 'READY') {
    throw new AppError('FILE_NOT_READY', 'PDF 업로드 검증이 끝나지 않았거나 실패했습니다.', {
      retryable: row.status === 'UPLOADING',
    });
  }
  const used = await client.query(
    `SELECT 1 FROM textbook_versions WHERE source_pdf_asset_id = $1 LIMIT 1`,
    [assetId],
  );
  if (used.rowCount)
    throw errors.validation({ pdfAssetId: assetId }, '이미 교재에 연결된 PDF입니다.');
}

export async function textbookRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/v1/textbooks', async (req) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    return withTenantTx(app.pool, tenantOf(p), async (c) => ({
      textbooks: await loadTextbooks(c),
    }));
  });

  app.get('/api/v1/textbooks/:id', async (req) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = idParam.parse(req.params);
    return withTenantTx(app.pool, tenantOf(p), async (c) => {
      const [t] = await loadTextbooks(c, id);
      if (!t) throw errors.notFound('교재를 찾을 수 없습니다.');
      return t;
    });
  });

  /** 교재 + 버전 1을 한 트랜잭션으로 만든다. Idempotency-Key 지원. */
  app.post('/api/v1/textbooks', async (req, reply) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const body = CreateTextbookRequest.parse(req.body);
    const key = idempotencyKeyOf(req);
    const result = await withTenantTx(app.pool, tenantOf(p), (c) =>
      runIdempotent(c, scope(p), key, 'textbook.create', body, async () => {
        await assertFreshPdf(c, body.pdfAssetId);
        const t = await c.query<{ id: string }>(
          `INSERT INTO textbooks (academy_id, title, grade, subject, edition_label, created_by_membership_id)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
          [
            p.academyId,
            body.title,
            body.grade ?? null,
            body.subject ?? null,
            body.editionLabel ?? null,
            p.membershipId,
          ],
        );
        const textbookId = t.rows[0]!.id;
        const v = await c.query<{ id: string }>(
          `INSERT INTO textbook_versions (academy_id, textbook_id, source_pdf_asset_id, version, page_count)
           VALUES ($1, $2, $3, 1, $4) RETURNING id`,
          [p.academyId, textbookId, body.pdfAssetId, body.pageCount],
        );
        await audit(c, {
          academyId: p.academyId,
          actorKind: 'MEMBER',
          actorId: p.membershipId,
          action: 'textbook.create',
          targetType: 'textbook',
          targetId: textbookId,
          payload: { versionId: v.rows[0]!.id, pageCount: body.pageCount },
        });
        const [dto] = await loadTextbooks(c, textbookId);
        return { status: 201, body: dto! };
      }),
    );
    return reply.status(result.status).send(result.body);
  });

  app.post('/api/v1/textbooks/:id/versions', async (req, reply) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = idParam.parse(req.params);
    const body = AddTextbookVersionRequest.parse(req.body);
    const key = idempotencyKeyOf(req);
    const result = await withTenantTx(app.pool, tenantOf(p), (c) =>
      runIdempotent(c, scope(p), key, 'textbook.addVersion', { id, ...body }, async () => {
        const t = await c.query(
          `SELECT 1 FROM textbooks WHERE id = $1 AND archived_at IS NULL FOR UPDATE`,
          [id],
        );
        if (!t.rowCount) throw errors.notFound('교재를 찾을 수 없습니다.');
        await assertFreshPdf(c, body.pdfAssetId);
        const v = await c.query<{ id: string; version: number }>(
          `INSERT INTO textbook_versions (academy_id, textbook_id, source_pdf_asset_id, version, page_count)
           VALUES ($1, $2, $3, (SELECT COALESCE(max(version), 0) + 1 FROM textbook_versions WHERE textbook_id = $2), $4)
           RETURNING id, version`,
          [p.academyId, id, body.pdfAssetId, body.pageCount],
        );
        await audit(c, {
          academyId: p.academyId,
          actorKind: 'MEMBER',
          actorId: p.membershipId,
          action: 'textbook.addVersion',
          targetType: 'textbook',
          targetId: id,
          payload: { versionId: v.rows[0]!.id, version: v.rows[0]!.version },
        });
        const [dto] = await loadTextbooks(c, id);
        return { status: 201, body: dto! };
      }),
    );
    return reply.status(result.status).send(result.body);
  });
}

function scope(p: MemberPrincipal) {
  return { academyId: p.academyId, actorKind: 'MEMBER' as const, actorId: p.membershipId };
}
