import type { FastifyInstance } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import {
  BlockListQuery,
  ConceptConfig,
  CreateBlockRequest,
  CropBlockRequest,
  VideoConfig,
  PublishBlockRequest,
  SetUnitAnswerRequest,
  UpdateDraftRequest,
  type AnswerMode,
  type AnswerStatus,
  type AssetStatus,
  type BlockKind,
  type BlockListItemDto,
  type BlockVersionDto,
  type BlockVersionStatus,
  type NormalizedRect,
  type Rotation,
  type UnitDto,
  type UnitKind,
} from '@chakchak/contracts';
import { requireMember } from '../auth/plugin.js';
import { tenantOf, type MemberPrincipal } from '../auth/principal.js';
import { withTenantTx } from '../db/tenant.js';
import { AppError, errors } from '../errors.js';
import { audit } from '../lib/audit.js';
import { idempotencyKeyOf, runIdempotent } from '../lib/idempotency.js';
import { hasVisibleStrokes, loadOps } from '../ink/ops.js';

const idParam = z.object({ id: z.uuid() });
const unitParam = z.object({ id: z.uuid(), unitId: z.uuid() });

function scope(p: MemberPrincipal) {
  return { academyId: p.academyId, actorKind: 'MEMBER' as const, actorId: p.membershipId };
}

// ---------------------------------------------------------------------------
// DTO 로더
// ---------------------------------------------------------------------------

interface VersionRow {
  id: string;
  template_id: string;
  kind: BlockKind;
  title_snapshot: string;
  version: number;
  status: BlockVersionStatus;
  revision: string | number;
  published_at: Date | null;
  created_at: Date;
  updated_at: Date;
  config: Record<string, unknown>;
}

interface UnitRow {
  id: string;
  ordinal: number;
  label: string;
  unit_kind: UnitKind;
  background_asset_id: string | null;
  logical_width: number;
  logical_height: number;
  answer_mode: AnswerMode;
  ak_status: AnswerStatus | null;
  ink_document_id: string | null;
  layer_id: string | null;
  answer_version: string | number | null;
  problems: {
    problemSourceId: string;
    stableProblemId: string;
    textbookTitle: string | null;
    pageIndex: number | null;
  }[];
}

interface SourceRow {
  problem_source_id: string;
  stable_problem_id: string;
  textbook_id: string;
  textbook_title: string;
  textbook_version_id: string;
  textbook_version: number;
  page_index: number;
  printed_page_label: string | null;
  rotation: Rotation;
  crop_rect: NormalizedRect;
}

export async function loadUnits(client: PoolClient, versionId: string): Promise<UnitDto[]> {
  const r = await client.query<UnitRow>(
    `SELECT u.id, u.ordinal, u.label, u.unit_kind, u.background_asset_id, u.logical_width, u.logical_height, u.answer_mode,
            ak.status AS ak_status, ak.ink_document_id, ak.answer_version,
            (SELECT l.id FROM ink_layers l WHERE l.document_id = ak.ink_document_id AND l.layer_kind = 'ANSWER' LIMIT 1) AS layer_id,
            COALESCE((SELECT json_agg(json_build_object(
                        'problemSourceId', ps.id, 'stableProblemId', ps.stable_problem_id,
                        'textbookTitle', tb.title, 'pageIndex', ps.page_index) ORDER BY up.ordinal)
                        FROM unit_problems up JOIN problem_sources ps ON ps.id = up.problem_source_id
                        LEFT JOIN textbook_versions tv ON tv.id = ps.textbook_version_id
                        LEFT JOIN textbooks tb ON tb.id = tv.textbook_id
                       WHERE up.unit_id = u.id), '[]'::json) AS problems
       FROM block_units u LEFT JOIN answer_keys ak ON ak.unit_id = u.id
      WHERE u.block_version_id = $1 ORDER BY u.ordinal`,
    [versionId],
  );
  const units: UnitDto[] = [];
  for (const u of r.rows) {
    const hasStrokes = u.ink_document_id
      ? hasVisibleStrokes(await loadOps(client, u.ink_document_id))
      : false;
    units.push({
      id: u.id,
      ordinal: u.ordinal,
      label: u.label,
      unitKind: u.unit_kind,
      backgroundAssetId: u.background_asset_id,
      logicalWidth: u.logical_width,
      logicalHeight: u.logical_height,
      answerMode: u.answer_mode,
      answer: {
        status: u.ak_status ?? 'EMPTY',
        inkDocumentId: u.ink_document_id,
        layerId: u.layer_id,
        answerVersion: u.answer_version === null ? null : Number(u.answer_version),
        hasStrokes,
      },
      problems: u.problems,
    });
  }
  return units;
}

export async function loadBlockVersion(
  client: PoolClient,
  versionId: string,
): Promise<BlockVersionDto | null> {
  const v = await client.query<VersionRow>(
    `SELECT bv.id, bv.template_id, bt.kind, bv.title_snapshot, bv.version, bv.status, bv.revision,
            bv.published_at, bv.created_at, bv.updated_at, bv.config
       FROM block_versions bv JOIN block_templates bt ON bt.id = bv.template_id
      WHERE bv.id = $1`,
    [versionId],
  );
  const row = v.rows[0];
  if (!row) return null;
  const src = await client.query<SourceRow>(
    `SELECT ps.id AS problem_source_id, ps.stable_problem_id, tb.id AS textbook_id, tb.title AS textbook_title,
            tv.id AS textbook_version_id, tv.version AS textbook_version, ps.page_index, ps.printed_page_label,
            ps.rotation, ps.crop_rect
       FROM block_units u
       JOIN unit_problems up ON up.unit_id = u.id
       JOIN problem_sources ps ON ps.id = up.problem_source_id
       JOIN textbook_versions tv ON tv.id = ps.textbook_version_id
       JOIN textbooks tb ON tb.id = tv.textbook_id
      WHERE u.block_version_id = $1 ORDER BY u.ordinal, up.ordinal LIMIT 1`,
    [versionId],
  );
  const others = await client.query<{ id: string; version: number; status: BlockVersionStatus }>(
    `SELECT id, version, status FROM block_versions WHERE template_id = $1 AND id <> $2 ORDER BY version DESC`,
    [row.template_id, versionId],
  );
  const s = src.rows[0];
  return {
    id: row.id,
    templateId: row.template_id,
    kind: row.kind,
    title: row.title_snapshot,
    version: row.version,
    status: row.status,
    revision: Number(row.revision),
    publishedAt: row.published_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    config: row.config ?? {},
    source: s
      ? {
          problemSourceId: s.problem_source_id,
          stableProblemId: s.stable_problem_id,
          textbookId: s.textbook_id,
          textbookTitle: s.textbook_title,
          textbookVersionId: s.textbook_version_id,
          textbookVersion: s.textbook_version,
          pageIndex: s.page_index,
          printedPageLabel: s.printed_page_label,
          rotation: s.rotation,
          rect: s.crop_rect,
        }
      : null,
    units: await loadUnits(client, versionId),
    otherVersions: others.rows,
  };
}

// ---------------------------------------------------------------------------
// 공용 생성 로직
// ---------------------------------------------------------------------------

/** 정답 ink 문서 + ANSWER 레이어 생성. 호출자가 academy 컨텍스트 트랜잭션 안에 있어야 한다. */
export async function createAnswerDocument(
  client: PoolClient,
  p: { academyId: string; membershipId: string },
  dims: { width: number; height: number; backgroundAssetId: string | null },
): Promise<{ documentId: string; layerId: string }> {
  const d = await client.query<{ id: string }>(
    `INSERT INTO ink_documents (academy_id, purpose, logical_width, logical_height, background_asset_id)
     VALUES ($1, 'ANSWER', $2, $3, $4) RETURNING id`,
    [p.academyId, dims.width, dims.height, dims.backgroundAssetId],
  );
  const l = await client.query<{ id: string }>(
    `INSERT INTO ink_layers (academy_id, document_id, layer_kind, owner_membership_id)
     VALUES ($1, $2, 'ANSWER', $3) RETURNING id`,
    [p.academyId, d.rows[0]!.id, p.membershipId],
  );
  return { documentId: d.rows[0]!.id, layerId: l.rows[0]!.id };
}

export async function lockDraft(client: PoolClient, versionId: string) {
  const r = await client.query<{
    status: BlockVersionStatus;
    revision: string;
    template_id: string;
    kind: BlockKind;
  }>(
    `SELECT bv.status, bv.revision, bv.template_id, bt.kind FROM block_versions bv
       JOIN block_templates bt ON bt.id = bv.template_id WHERE bv.id = $1 FOR UPDATE OF bv`,
    [versionId],
  );
  const row = r.rows[0];
  if (!row) throw errors.notFound('블록을 찾을 수 없습니다.');
  return { ...row, revision: Number(row.revision) };
}

export function assertRevision(current: number, expected: number) {
  if (current !== expected) {
    throw new AppError(
      'REVISION_CONFLICT',
      '다른 곳에서 먼저 수정되었습니다. 다시 불러와 주세요.',
      {
        details: { currentRevision: current },
      },
    );
  }
}

/** 종류별 설정 검사. 한 문제 블록은 설정을 바꾸지 않는다. */
function parseConfig(kind: BlockKind, raw: unknown): Record<string, unknown> {
  if (kind === 'CONCEPT') return ConceptConfig.parse(raw);
  if (kind === 'VIDEO') return VideoConfig.parse(raw);
  throw errors.validation({ kind }, '이 종류의 블록은 설정을 직접 바꿀 수 없습니다.');
}

/** 게시 전 종류별 필수값 검사 (02 §2 '필수 정답과 단위 구성 검증'). */
async function assertPublishable(
  client: PoolClient,
  kind: BlockKind,
  versionId: string,
  config: Record<string, unknown>,
): Promise<void> {
  if (kind === 'CONCEPT') return;
  if (kind === 'VIDEO') {
    const v = VideoConfig.parse(config);
    if (!v.source)
      throw new AppError(
        'INVALID_TRANSITION',
        '영상이 없습니다. 영상 파일을 올리거나 YouTube 주소를 넣어 주세요.',
      );
    if (v.source.type === 'ASSET') {
      const a = await client.query<{ status: AssetStatus }>(
        `SELECT status FROM assets WHERE id = $1 AND kind = 'VIDEO'`,
        [v.source.assetId],
      );
      if (!a.rows[0]) throw errors.notFound('영상 파일을 찾을 수 없습니다.');
      if (a.rows[0].status !== 'READY')
        throw new AppError('FILE_NOT_READY', '영상 업로드가 아직 끝나지 않았습니다.');
    }
    return;
  }
  const units = await loadUnits(client, versionId);
  if (units.length === 0)
    throw new AppError('INVALID_TRANSITION', '문항이 없는 블록은 게시할 수 없습니다.');
  const missing = units.filter((u) => u.answerMode === 'HANDWRITTEN' && !u.answer.hasStrokes);
  if (missing.length) {
    throw new AppError(
      'INVALID_TRANSITION',
      '정답이 없는 문항이 있습니다. 정답을 쓰거나 "강사 직접 확인"으로 바꿔 주세요.',
      { details: { missingAnswerUnitIds: missing.map((u) => u.id) } },
    );
  }
  for (const u of units) {
    if (!u.answer.inkDocumentId) continue;
    const d = await client.query<{ latest_seq: string }>(
      `SELECT latest_seq FROM ink_documents WHERE id = $1 FOR UPDATE`,
      [u.answer.inkDocumentId],
    );
    await client.query(
      `UPDATE answer_keys SET status = 'FIXED', answer_version = $2 WHERE unit_id = $1`,
      [u.id, Number(d.rows[0]!.latest_seq)],
    );
  }
}

// ---------------------------------------------------------------------------
// 라우트
// ---------------------------------------------------------------------------

export async function blockRoutes(app: FastifyInstance): Promise<void> {
  /** 개념 설명·동영상·독립 세트 블록 초안 (M3-2·3). 단위는 독립 세트만 /units로 추가한다. */
  app.post('/api/v1/blocks', async (req, reply) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const body = CreateBlockRequest.parse(req.body);
    const key = idempotencyKeyOf(req);
    const result = await withTenantTx(app.pool, tenantOf(p), (c) =>
      runIdempotent(c, scope(p), key, 'block.create', body, async () => {
        const bt = await c.query<{ id: string }>(
          `INSERT INTO block_templates (academy_id, kind, title, created_by_membership_id)
           VALUES ($1, $2, $3, $4) RETURNING id`,
          [p.academyId, body.kind, body.title, p.membershipId],
        );
        const bv = await c.query<{ id: string }>(
          `INSERT INTO block_versions (academy_id, template_id, version, title_snapshot, config, created_by_membership_id)
           VALUES ($1, $2, 1, $3, $4, $5) RETURNING id`,
          [
            p.academyId,
            bt.rows[0]!.id,
            body.title,
            JSON.stringify(body.kind === 'INDEPENDENT_SET' ? {} : body.config),
            p.membershipId,
          ],
        );
        await audit(c, {
          academyId: p.academyId,
          actorKind: 'MEMBER',
          actorId: p.membershipId,
          action: 'block.create',
          targetType: 'block_version',
          targetId: bv.rows[0]!.id,
          afterRevision: 0,
          payload: { kind: body.kind },
        });
        return { status: 201, body: (await loadBlockVersion(c, bv.rows[0]!.id))! };
      }),
    );
    return reply.status(result.status).send(result.body);
  });

  /** 06 §3 크롭 → 한 문제 블록 초안. problem_source·template·version·unit·answer_key·ink 문서를 한 트랜잭션에 만든다. */
  app.post('/api/v1/blocks/crops', async (req, reply) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const body = CropBlockRequest.parse(req.body);
    const key = idempotencyKeyOf(req);
    const result = await withTenantTx(app.pool, tenantOf(p), (c) =>
      runIdempotent(c, scope(p), key, 'block.crop', body, async () => {
        const tv = await c.query<{
          id: string;
          page_count: number | null;
          pdf_status: AssetStatus;
          textbook_title: string;
        }>(
          `SELECT tv.id, tv.page_count, a.status AS pdf_status, tb.title AS textbook_title
             FROM textbook_versions tv
             JOIN textbooks tb ON tb.id = tv.textbook_id
             JOIN assets a ON a.id = tv.source_pdf_asset_id
            WHERE tv.id = $1`,
          [body.textbookVersionId],
        );
        const version = tv.rows[0];
        if (!version) throw errors.notFound('교재 버전을 찾을 수 없습니다.');
        if (version.pdf_status !== 'READY')
          throw new AppError('FILE_NOT_READY', '교재 PDF가 아직 준비되지 않았습니다.');
        if (version.page_count !== null && body.pageIndex >= version.page_count) {
          throw errors.validation(
            { pageIndex: body.pageIndex, pageCount: version.page_count },
            '페이지 번호가 교재 범위를 벗어났습니다.',
          );
        }
        const crop = await c.query<{ status: AssetStatus }>(
          `SELECT status FROM assets WHERE id = $1 AND kind = 'PROBLEM_CROP' FOR UPDATE`,
          [body.cropAssetId],
        );
        if (!crop.rows[0]) throw errors.notFound('크롭 이미지를 찾을 수 없습니다.');
        if (crop.rows[0].status !== 'READY')
          throw new AppError('FILE_NOT_READY', '크롭 이미지 업로드가 끝나지 않았습니다.', {
            retryable: crop.rows[0].status === 'UPLOADING',
          });
        const usedCrop = await c.query(
          `SELECT 1 FROM problem_sources WHERE crop_asset_id = $1 LIMIT 1`,
          [body.cropAssetId],
        );
        if (usedCrop.rowCount)
          throw errors.validation(
            { cropAssetId: body.cropAssetId },
            '이미 사용된 크롭 이미지입니다.',
          );

        const ps = await c.query<{ id: string }>(
          `INSERT INTO problem_sources (academy_id, textbook_version_id, page_index, printed_page_label, rotation, crop_rect, crop_asset_id, created_by_membership_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
          [
            p.academyId,
            body.textbookVersionId,
            body.pageIndex,
            body.printedPageLabel ?? null,
            body.rotation,
            JSON.stringify(body.rect),
            body.cropAssetId,
            p.membershipId,
          ],
        );
        const bt = await c.query<{ id: string }>(
          `INSERT INTO block_templates (academy_id, kind, title, created_by_membership_id)
           VALUES ($1, 'SINGLE_PROBLEM', $2, $3) RETURNING id`,
          [p.academyId, body.title, p.membershipId],
        );
        const bv = await c.query<{ id: string }>(
          `INSERT INTO block_versions (academy_id, template_id, version, title_snapshot, config, created_by_membership_id)
           VALUES ($1, $2, 1, $3, $4, $5) RETURNING id`,
          [
            p.academyId,
            bt.rows[0]!.id,
            body.title,
            JSON.stringify({ viewportConvention: body.viewportConvention }),
            p.membershipId,
          ],
        );
        const versionId = bv.rows[0]!.id;
        const ink = await createAnswerDocument(c, p, {
          width: body.imageWidth,
          height: body.imageHeight,
          backgroundAssetId: body.cropAssetId,
        });
        const unit = await c.query<{ id: string }>(
          `INSERT INTO block_units (academy_id, block_version_id, ordinal, label, unit_kind, background_asset_id, logical_width, logical_height, answer_mode)
           VALUES ($1, $2, 0, '문제', 'PROBLEM', $3, $4, $5, 'HANDWRITTEN') RETURNING id`,
          [p.academyId, versionId, body.cropAssetId, body.imageWidth, body.imageHeight],
        );
        await c.query(
          `INSERT INTO unit_problems (academy_id, unit_id, problem_source_id, ordinal) VALUES ($1, $2, $3, 0)`,
          [p.academyId, unit.rows[0]!.id, ps.rows[0]!.id],
        );
        await c.query(
          `INSERT INTO answer_keys (academy_id, unit_id, ink_document_id, status) VALUES ($1, $2, $3, 'EMPTY')`,
          [p.academyId, unit.rows[0]!.id, ink.documentId],
        );
        await audit(c, {
          academyId: p.academyId,
          actorKind: 'MEMBER',
          actorId: p.membershipId,
          action: 'block.crop',
          targetType: 'block_version',
          targetId: versionId,
          afterRevision: 0,
          payload: {
            textbookVersionId: body.textbookVersionId,
            pageIndex: body.pageIndex,
            rotation: body.rotation,
          },
        });
        return { status: 201, body: (await loadBlockVersion(c, versionId))! };
      }),
    );
    return reply.status(result.status).send(result.body);
  });

  /** 보관함 목록. 템플릿마다 최신 버전(초안 우선) 하나. */
  app.get('/api/v1/blocks', async (req) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const q = BlockListQuery.parse(req.query);
    return withTenantTx(app.pool, tenantOf(p), async (c) => {
      const r = await c.query<{
        template_id: string;
        kind: BlockKind;
        title: string;
        id: string;
        version: number;
        status: BlockVersionStatus;
        published_at: Date | null;
        updated_at: Date;
        published_version_id: string | null;
        thumbnail_asset_id: string | null;
        total: string;
        ready: string;
        teacher_direct: string;
        textbook_id: string | null;
        textbook_title: string | null;
        page_index: number | null;
      }>(
        `WITH latest AS (
           SELECT DISTINCT ON (template_id) * FROM block_versions
            ORDER BY template_id, (status = 'DRAFT') DESC, version DESC
         ), pub AS (
           SELECT DISTINCT ON (template_id) template_id, id FROM block_versions
            WHERE status = 'PUBLISHED' ORDER BY template_id, version DESC
         ), src AS (
           SELECT u.block_version_id, tb.id AS textbook_id, tb.title AS textbook_title, ps.page_index,
                  row_number() OVER (PARTITION BY u.block_version_id ORDER BY u.ordinal, up.ordinal) AS rn
             FROM block_units u
             JOIN unit_problems up ON up.unit_id = u.id
             JOIN problem_sources ps ON ps.id = up.problem_source_id
             JOIN textbook_versions tv ON tv.id = ps.textbook_version_id
             JOIN textbooks tb ON tb.id = tv.textbook_id
         )
         SELECT t.id AS template_id, t.kind, l.title_snapshot AS title, l.id, l.version, l.status, l.published_at, l.updated_at,
                pub.id AS published_version_id,
                (SELECT u.background_asset_id FROM block_units u WHERE u.block_version_id = l.id ORDER BY u.ordinal LIMIT 1) AS thumbnail_asset_id,
                (SELECT count(*) FROM block_units u WHERE u.block_version_id = l.id) AS total,
                (SELECT count(*) FROM block_units u JOIN answer_keys ak ON ak.unit_id = u.id
                  WHERE u.block_version_id = l.id AND u.answer_mode = 'HANDWRITTEN' AND ak.status <> 'EMPTY') AS ready,
                (SELECT count(*) FROM block_units u WHERE u.block_version_id = l.id AND u.answer_mode = 'TEACHER_DIRECT') AS teacher_direct,
                s.textbook_id, s.textbook_title, s.page_index
           FROM block_templates t
           JOIN latest l ON l.template_id = t.id
           LEFT JOIN pub ON pub.template_id = t.id
           LEFT JOIN src s ON s.block_version_id = l.id AND s.rn = 1
          WHERE t.archived_at IS NULL
            AND ($1::text IS NULL OR t.kind = $1)
            AND ($2::text IS NULL OR l.status = $2)
            AND ($3::uuid IS NULL OR s.textbook_id = $3)
            AND ($4::text IS NULL OR l.title_snapshot ILIKE '%' || $4 || '%' OR s.textbook_title ILIKE '%' || $4 || '%')
          ORDER BY l.updated_at DESC`,
        [q.kind ?? null, q.status ?? null, q.textbookId ?? null, q.q ?? null],
      );
      const items: BlockListItemDto[] = r.rows.map((x) => ({
        templateId: x.template_id,
        kind: x.kind,
        title: x.title,
        latestVersion: {
          id: x.id,
          version: x.version,
          status: x.status,
          publishedAt: x.published_at?.toISOString() ?? null,
          updatedAt: x.updated_at.toISOString(),
        },
        publishedVersionId: x.published_version_id,
        thumbnailAssetId: x.thumbnail_asset_id,
        answerSummary: {
          total: Number(x.total),
          ready: Number(x.ready),
          teacherDirect: Number(x.teacher_direct),
        },
        source:
          x.textbook_id && x.textbook_title !== null && x.page_index !== null
            ? {
                textbookId: x.textbook_id,
                textbookTitle: x.textbook_title,
                pageIndex: x.page_index,
              }
            : null,
      }));
      return { blocks: items };
    });
  });

  app.get('/api/v1/block-versions/:id', async (req) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = idParam.parse(req.params);
    return withTenantTx(app.pool, tenantOf(p), async (c) => {
      const dto = await loadBlockVersion(c, id);
      if (!dto) throw errors.notFound('블록을 찾을 수 없습니다.');
      return dto;
    });
  });

  /** 초안 제목·설정 변경 */
  app.patch('/api/v1/block-versions/:id', async (req) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = idParam.parse(req.params);
    const body = UpdateDraftRequest.parse(req.body);
    return withTenantTx(app.pool, tenantOf(p), async (c) => {
      const cur = await lockDraft(c, id);
      if (cur.status !== 'DRAFT')
        throw new AppError(
          'INVALID_TRANSITION',
          '게시된 블록은 수정할 수 없습니다. 새 버전을 만드세요.',
        );
      assertRevision(cur.revision, body.expectedRevision);
      if (body.title !== undefined) {
        await c.query(`UPDATE block_versions SET title_snapshot = $2 WHERE id = $1`, [
          id,
          body.title,
        ]);
        await c.query(`UPDATE block_templates SET title = $2 WHERE id = $1`, [
          cur.template_id,
          body.title,
        ]);
      }
      if (body.config !== undefined) {
        const config = parseConfig(cur.kind, body.config);
        if (cur.kind === 'VIDEO') {
          const v = VideoConfig.parse(config);
          if (v.source?.type === 'ASSET') {
            const a = await c.query(`SELECT 1 FROM assets WHERE id = $1 AND kind = 'VIDEO'`, [
              v.source.assetId,
            ]);
            if (!a.rowCount) throw errors.notFound('영상 파일을 찾을 수 없습니다.');
          }
        }
        await c.query(`UPDATE block_versions SET config = $2 WHERE id = $1`, [
          id,
          JSON.stringify(config),
        ]);
      }
      await c.query(`UPDATE block_versions SET revision = revision + 1 WHERE id = $1`, [id]);
      return (await loadBlockVersion(c, id))!;
    });
  });

  /** 초안 unit의 정답 방식 설정. 손글씨면 ink 문서를 보장하고, 강사 직접 확인이면 게시 시 정답 누락 검사를 면제한다. */
  app.put('/api/v1/block-versions/:id/units/:unitId/answer', async (req) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id, unitId } = unitParam.parse(req.params);
    const body = SetUnitAnswerRequest.parse(req.body);
    return withTenantTx(app.pool, tenantOf(p), async (c) => {
      const cur = await lockDraft(c, id);
      if (cur.status !== 'DRAFT')
        throw new AppError(
          'INVALID_TRANSITION',
          '게시된 블록의 정답은 바꿀 수 없습니다. 새 버전을 만드세요.',
        );
      const u = await c.query<{
        id: string;
        logical_width: number;
        logical_height: number;
        background_asset_id: string | null;
        ink_document_id: string | null;
      }>(
        `SELECT u.id, u.logical_width, u.logical_height, u.background_asset_id, ak.ink_document_id
           FROM block_units u LEFT JOIN answer_keys ak ON ak.unit_id = u.id
          WHERE u.id = $1 AND u.block_version_id = $2`,
        [unitId, id],
      );
      const unit = u.rows[0];
      if (!unit) throw errors.notFound('문항을 찾을 수 없습니다.');
      if (!unit.ink_document_id) {
        const ink = await createAnswerDocument(c, p, {
          width: unit.logical_width,
          height: unit.logical_height,
          backgroundAssetId: unit.background_asset_id,
        });
        await c.query(
          `INSERT INTO answer_keys (academy_id, unit_id, ink_document_id, status) VALUES ($1, $2, $3, 'EMPTY')
           ON CONFLICT (unit_id) DO UPDATE SET ink_document_id = EXCLUDED.ink_document_id`,
          [p.academyId, unitId, ink.documentId],
        );
      }
      await c.query(`UPDATE block_units SET answer_mode = $2 WHERE id = $1`, [unitId, body.mode]);
      await c.query(`UPDATE block_versions SET revision = revision + 1 WHERE id = $1`, [id]);
      const units = await loadUnits(c, id);
      return units.find((x) => x.id === unitId)!;
    });
  });

  /**
   * 게시 (BLK-01): 손글씨 정답 모드인데 획이 없는 문항이 있으면 차단. '강사 직접 확인' 문항은 예외.
   * 게시 시 answer_keys.answer_version = ink 문서 latest_seq로 고정하고 교재 버전을 불변 처리한다.
   * 개념 설명은 제한 없음, 동영상은 소스(READY 파일 또는 YouTube ID)가 있어야 한다.
   */
  app.post('/api/v1/block-versions/:id/publish', async (req, reply) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = idParam.parse(req.params);
    const body = PublishBlockRequest.parse(req.body);
    const key = idempotencyKeyOf(req);
    const result = await withTenantTx(app.pool, tenantOf(p), (c) =>
      runIdempotent(c, scope(p), key, 'block.publish', { id, ...body }, async () => {
        const cur = await lockDraft(c, id);
        if (cur.status !== 'DRAFT')
          throw new AppError('INVALID_TRANSITION', '이미 게시된 블록입니다.');
        assertRevision(cur.revision, body.expectedRevision);
        const cfg = await c.query<{ config: Record<string, unknown> }>(
          `SELECT config FROM block_versions WHERE id = $1`,
          [id],
        );
        await assertPublishable(c, cur.kind, id, cfg.rows[0]!.config ?? {});
        await c.query(
          `UPDATE block_versions SET status = 'PUBLISHED', published_at = now(), revision = revision + 1 WHERE id = $1`,
          [id],
        );
        await c.query(
          `UPDATE textbook_versions SET immutable_at = COALESCE(immutable_at, now())
            WHERE id IN (SELECT ps.textbook_version_id FROM block_units u
                           JOIN unit_problems up ON up.unit_id = u.id
                           JOIN problem_sources ps ON ps.id = up.problem_source_id
                          WHERE u.block_version_id = $1)`,
          [id],
        );
        await audit(c, {
          academyId: p.academyId,
          actorKind: 'MEMBER',
          actorId: p.membershipId,
          action: 'block.publish',
          targetType: 'block_version',
          targetId: id,
          beforeRevision: cur.revision,
          afterRevision: cur.revision + 1,
        });
        return { status: 200, body: (await loadBlockVersion(c, id))! };
      }),
    );
    return reply.status(result.status).send(result.body);
  });

  /**
   * BLK-02: 게시 버전의 수정은 새 초안 버전으로. 문항·원본·정답 획을 복사한다. 기존 배정은 이전 버전을 계속 가리킨다.
   * 같은 템플릿에 이미 초안이 있으면 그 초안을 돌려준다.
   */
  app.post('/api/v1/block-versions/:id/revise', async (req, reply) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = idParam.parse(req.params);
    const key = idempotencyKeyOf(req);
    const result = await withTenantTx(app.pool, tenantOf(p), (c) =>
      runIdempotent(c, scope(p), key, 'block.revise', { id }, async () => {
        const cur = await lockDraft(c, id);
        if (cur.status !== 'PUBLISHED')
          throw new AppError('INVALID_TRANSITION', '초안은 바로 수정할 수 있습니다.');
        const existingDraft = await c.query<{ id: string }>(
          `SELECT id FROM block_versions WHERE template_id = $1 AND status = 'DRAFT' LIMIT 1`,
          [cur.template_id],
        );
        if (existingDraft.rows[0]) {
          return { status: 200, body: (await loadBlockVersion(c, existingDraft.rows[0].id))! };
        }
        const nv = await c.query<{ id: string; version: number }>(
          `INSERT INTO block_versions (academy_id, template_id, version, title_snapshot, config, created_by_membership_id)
           SELECT academy_id, template_id, (SELECT max(version) + 1 FROM block_versions WHERE template_id = $2),
                  title_snapshot, config, $3
             FROM block_versions WHERE id = $1 RETURNING id, version`,
          [id, cur.template_id, p.membershipId],
        );
        const newId = nv.rows[0]!.id;
        const units = await c.query<{
          id: string;
          ordinal: number;
          label: string;
          unit_kind: UnitKind;
          background_asset_id: string | null;
          logical_width: number;
          logical_height: number;
          answer_mode: AnswerMode;
          ink_document_id: string | null;
        }>(
          `SELECT u.id, u.ordinal, u.label, u.unit_kind, u.background_asset_id, u.logical_width, u.logical_height, u.answer_mode, ak.ink_document_id
             FROM block_units u LEFT JOIN answer_keys ak ON ak.unit_id = u.id
            WHERE u.block_version_id = $1 ORDER BY u.ordinal`,
          [id],
        );
        for (const u of units.rows) {
          const nu = await c.query<{ id: string }>(
            `INSERT INTO block_units (academy_id, block_version_id, ordinal, label, unit_kind, background_asset_id, logical_width, logical_height, answer_mode)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
            [
              p.academyId,
              newId,
              u.ordinal,
              u.label,
              u.unit_kind,
              u.background_asset_id,
              u.logical_width,
              u.logical_height,
              u.answer_mode,
            ],
          );
          await c.query(
            `INSERT INTO unit_problems (academy_id, unit_id, problem_source_id, ordinal)
             SELECT academy_id, $2, problem_source_id, ordinal FROM unit_problems WHERE unit_id = $1`,
            [u.id, nu.rows[0]!.id],
          );
          const ink = await createAnswerDocument(c, p, {
            width: u.logical_width,
            height: u.logical_height,
            backgroundAssetId: u.background_asset_id,
          });
          let hasStrokes = false;
          if (u.ink_document_id) {
            const ops = await loadOps(c, u.ink_document_id);
            let seq = 0;
            for (const op of ops) {
              seq += 1;
              await c.query(
                `INSERT INTO ink_operations (academy_id, document_id, server_seq, layer_id, operation_id, client_id, client_seq, operation_type, stroke_id, chunk_index, payload)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
                [
                  p.academyId,
                  ink.documentId,
                  seq,
                  ink.layerId,
                  op.operationId,
                  '00000000-0000-4000-8000-000000000000',
                  seq,
                  op.type,
                  op.strokeId,
                  op.type === 'STROKE_CHUNK' ? op.chunkIndex : null,
                  JSON.stringify(op.payload),
                ],
              );
            }
            await c.query(`UPDATE ink_documents SET latest_seq = $2 WHERE id = $1`, [
              ink.documentId,
              seq,
            ]);
            hasStrokes = hasVisibleStrokes(ops);
          }
          await c.query(
            `INSERT INTO answer_keys (academy_id, unit_id, ink_document_id, status) VALUES ($1, $2, $3, $4)`,
            [p.academyId, nu.rows[0]!.id, ink.documentId, hasStrokes ? 'DRAFT' : 'EMPTY'],
          );
        }
        await audit(c, {
          academyId: p.academyId,
          actorKind: 'MEMBER',
          actorId: p.membershipId,
          action: 'block.revise',
          targetType: 'block_version',
          targetId: newId,
          payload: { fromVersionId: id },
        });
        return { status: 201, body: (await loadBlockVersion(c, newId))! };
      }),
    );
    return reply.status(result.status).send(result.body);
  });
}
