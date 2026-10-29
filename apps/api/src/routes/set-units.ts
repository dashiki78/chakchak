import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  AddSetUnitRequest,
  ProblemSourceListQuery,
  ReorderSetUnitsRequest,
  UpdateSetUnitRequest,
  type AssetStatus,
  type ProblemSourceListItemDto,
  type Rotation,
} from '@chakchak/contracts';
import { requireMember } from '../auth/plugin.js';
import { tenantOf } from '../auth/principal.js';
import { withTenantTx } from '../db/tenant.js';
import { AppError, errors } from '../errors.js';
import { audit } from '../lib/audit.js';
import { assertRevision, createAnswerDocument, loadBlockVersion, lockDraft } from './blocks.js';

const idParam = z.object({ id: z.uuid() });
const unitParam = z.object({ id: z.uuid(), unitId: z.uuid() });

/**
 * 독립 문제 세트의 단위 편집 (M3-3, 02 §5·03 §4). 세트 초안에만 단위를 추가·정리·삭제할 수 있고,
 * 단위마다 정답 ink 문서가 따로 생긴다(GRADE-03). 게시 뒤에는 새 버전(revise)에서만 바꾼다.
 */
export async function setUnitRoutes(app: FastifyInstance): Promise<void> {
  /** 묶음 단위를 만들 때 고를 크롭 문항 목록 (교재·검색 필터) */
  app.get('/api/v1/problem-sources', async (req) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const q = ProblemSourceListQuery.parse(req.query);
    return withTenantTx(app.pool, tenantOf(p), async (c) => {
      const r = await c.query<{
        id: string;
        stable_problem_id: string;
        textbook_id: string;
        textbook_title: string;
        page_index: number;
        rotation: Rotation;
        crop_asset_id: string | null;
        image_width: number | null;
        image_height: number | null;
        block_title: string | null;
        created_at: Date;
      }>(
        `SELECT ps.id, ps.stable_problem_id, tb.id AS textbook_id, tb.title AS textbook_title, ps.page_index, ps.rotation,
                ps.crop_asset_id,
                (SELECT u.logical_width FROM block_units u WHERE u.background_asset_id = ps.crop_asset_id LIMIT 1) AS image_width,
                (SELECT u.logical_height FROM block_units u WHERE u.background_asset_id = ps.crop_asset_id LIMIT 1) AS image_height,
                (SELECT bv.title_snapshot FROM unit_problems up JOIN block_units u ON u.id = up.unit_id
                   JOIN block_versions bv ON bv.id = u.block_version_id JOIN block_templates bt ON bt.id = bv.template_id
                  WHERE up.problem_source_id = ps.id AND bt.kind = 'SINGLE_PROBLEM' ORDER BY bv.version DESC LIMIT 1) AS block_title,
                ps.created_at
           FROM problem_sources ps
           JOIN textbook_versions tv ON tv.id = ps.textbook_version_id
           JOIN textbooks tb ON tb.id = tv.textbook_id
          WHERE ps.crop_asset_id IS NOT NULL
            AND ps.crop_rect IS NOT NULL
            AND NOT ((ps.crop_rect ->> 'x')::numeric = 0 AND (ps.crop_rect ->> 'y')::numeric = 0
                     AND (ps.crop_rect ->> 'width')::numeric = 1 AND (ps.crop_rect ->> 'height')::numeric = 1)
            AND ($1::uuid IS NULL OR tb.id = $1)
            AND ($2::text IS NULL OR tb.title ILIKE '%' || $2 || '%' OR EXISTS (
                  SELECT 1 FROM unit_problems up JOIN block_units u ON u.id = up.unit_id
                    JOIN block_versions bv ON bv.id = u.block_version_id
                   WHERE up.problem_source_id = ps.id AND bv.title_snapshot ILIKE '%' || $2 || '%'))
          ORDER BY tb.title, ps.page_index, ps.created_at
          LIMIT 300`,
        [q.textbookId ?? null, q.q ?? null],
      );
      const problemSources: ProblemSourceListItemDto[] = r.rows.map((x) => ({
        id: x.id,
        stableProblemId: x.stable_problem_id,
        textbookId: x.textbook_id,
        textbookTitle: x.textbook_title,
        pageIndex: x.page_index,
        rotation: x.rotation,
        cropAssetId: x.crop_asset_id,
        imageWidth: x.image_width,
        imageHeight: x.image_height,
        blockTitle: x.block_title,
        createdAt: x.created_at.toISOString(),
      }));
      return { problemSources };
    });
  });

  /** 세트 초안에 단위 추가: 교재 페이지(PAGE) 또는 크롭 묶음(GROUP, 하나면 PROBLEM). */
  app.post('/api/v1/block-versions/:id/units', async (req, reply) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = idParam.parse(req.params);
    const body = AddSetUnitRequest.parse(req.body);
    const dto = await withTenantTx(app.pool, tenantOf(p), async (c) => {
      const cur = await lockDraft(c, id);
      if (cur.kind !== 'INDEPENDENT_SET')
        throw new AppError('INVALID_TRANSITION', '독립 문제 세트에만 단위를 추가할 수 있습니다.');
      if (cur.status !== 'DRAFT')
        throw new AppError(
          'INVALID_TRANSITION',
          '게시된 세트는 바꿀 수 없습니다. 새 버전을 만드세요.',
        );

      // 배경 이미지: 이 학원의 READY 크롭 이미지이고 아직 어디에도 쓰이지 않아야 한다
      const img = await c.query<{ status: AssetStatus }>(
        `SELECT status FROM assets WHERE id = $1 AND kind = 'PROBLEM_CROP' FOR UPDATE`,
        [body.imageAssetId],
      );
      if (!img.rows[0]) throw errors.notFound('단위 이미지를 찾을 수 없습니다.');
      if (img.rows[0].status !== 'READY')
        throw new AppError('FILE_NOT_READY', '이미지 업로드가 끝나지 않았습니다.', {
          retryable: img.rows[0].status === 'UPLOADING',
        });
      const used = await c.query(
        `SELECT 1 FROM block_units WHERE background_asset_id = $1
         UNION ALL SELECT 1 FROM problem_sources WHERE crop_asset_id = $1 LIMIT 1`,
        [body.imageAssetId],
      );
      if (used.rowCount)
        throw errors.validation({ imageAssetId: body.imageAssetId }, '이미 사용된 이미지입니다.');

      const next = await c.query<{ n: number }>(
        `SELECT COALESCE(max(ordinal), -1)::int + 1 AS n FROM block_units WHERE block_version_id = $1`,
        [id],
      );
      const ordinal = next.rows[0]!.n;
      let unitKind: 'PAGE' | 'GROUP' | 'PROBLEM';
      let label: string;
      let problemSourceIds: string[];

      if (body.unitKind === 'PAGE') {
        const tv = await c.query<{ page_count: number | null; pdf_status: AssetStatus }>(
          `SELECT tv.page_count, a.status AS pdf_status FROM textbook_versions tv JOIN assets a ON a.id = tv.source_pdf_asset_id
            WHERE tv.id = $1`,
          [body.textbookVersionId],
        );
        const version = tv.rows[0];
        if (!version) throw errors.notFound('교재 버전을 찾을 수 없습니다.');
        if (version.pdf_status !== 'READY')
          throw new AppError('FILE_NOT_READY', '교재 PDF가 아직 준비되지 않았습니다.');
        if (version.page_count !== null && body.pageIndex >= version.page_count)
          throw errors.validation(
            { pageIndex: body.pageIndex, pageCount: version.page_count },
            '페이지 번호가 교재 범위를 벗어났습니다.',
          );
        // 페이지 전체를 가리키는 원본 (rect = 전체). 같은 페이지의 기존 페이지 원본이 있으면 재사용해 노출 이력을 잇는다.
        const existing = await c.query<{ id: string }>(
          `SELECT id FROM problem_sources
            WHERE textbook_version_id = $1 AND page_index = $2 AND rotation = $3 AND crop_rect IS NOT NULL
              AND (crop_rect ->> 'x')::numeric = 0 AND (crop_rect ->> 'y')::numeric = 0
              AND (crop_rect ->> 'width')::numeric = 1 AND (crop_rect ->> 'height')::numeric = 1
            LIMIT 1`,
          [body.textbookVersionId, body.pageIndex, body.rotation],
        );
        let psId = existing.rows[0]?.id;
        if (!psId) {
          const ps = await c.query<{ id: string }>(
            `INSERT INTO problem_sources (academy_id, textbook_version_id, page_index, printed_page_label, rotation, crop_rect, crop_asset_id, created_by_membership_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
            [
              p.academyId,
              body.textbookVersionId,
              body.pageIndex,
              body.printedPageLabel ?? null,
              body.rotation,
              JSON.stringify({ x: 0, y: 0, width: 1, height: 1 }),
              body.imageAssetId,
              p.membershipId,
            ],
          );
          psId = ps.rows[0]!.id;
        }
        unitKind = 'PAGE';
        label = body.label ?? `${body.printedPageLabel ?? body.pageIndex + 1}쪽`;
        problemSourceIds = [psId];
      } else {
        const ids = [...new Set(body.problemSourceIds)];
        const found = await c.query<{ id: string }>(
          `SELECT id FROM problem_sources WHERE id = ANY($1::uuid[]) AND crop_asset_id IS NOT NULL`,
          [ids],
        );
        if (found.rows.length !== ids.length) throw errors.notFound('문항을 찾을 수 없습니다.');
        unitKind = ids.length === 1 ? 'PROBLEM' : 'GROUP';
        label = body.label;
        problemSourceIds = body.problemSourceIds;
      }

      const unit = await c.query<{ id: string }>(
        `INSERT INTO block_units (academy_id, block_version_id, ordinal, label, unit_kind, background_asset_id, logical_width, logical_height, answer_mode)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'HANDWRITTEN') RETURNING id`,
        [
          p.academyId,
          id,
          ordinal,
          label,
          unitKind,
          body.imageAssetId,
          body.imageWidth,
          body.imageHeight,
        ],
      );
      const unitId = unit.rows[0]!.id;
      for (let i = 0; i < problemSourceIds.length; i++) {
        await c.query(
          `INSERT INTO unit_problems (academy_id, unit_id, problem_source_id, ordinal) VALUES ($1, $2, $3, $4)`,
          [p.academyId, unitId, problemSourceIds[i], i],
        );
      }
      const ink = await createAnswerDocument(c, p, {
        width: body.imageWidth,
        height: body.imageHeight,
        backgroundAssetId: body.imageAssetId,
      });
      await c.query(
        `INSERT INTO answer_keys (academy_id, unit_id, ink_document_id, status) VALUES ($1, $2, $3, 'EMPTY')`,
        [p.academyId, unitId, ink.documentId],
      );
      await c.query(`UPDATE block_versions SET revision = revision + 1 WHERE id = $1`, [id]);
      await audit(c, {
        academyId: p.academyId,
        actorKind: 'MEMBER',
        actorId: p.membershipId,
        action: 'set.unit.add',
        targetType: 'block_version',
        targetId: id,
        payload: { unitId, unitKind, problems: problemSourceIds.length },
      });
      return (await loadBlockVersion(c, id))!;
    });
    return reply.status(201).send(dto);
  });

  /** 단위 라벨 변경 (초안만) */
  app.patch('/api/v1/block-versions/:id/units/:unitId', async (req) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id, unitId } = unitParam.parse(req.params);
    const body = UpdateSetUnitRequest.parse(req.body);
    return withTenantTx(app.pool, tenantOf(p), async (c) => {
      const cur = await lockDraft(c, id);
      if (cur.status !== 'DRAFT')
        throw new AppError(
          'INVALID_TRANSITION',
          '게시된 세트는 바꿀 수 없습니다. 새 버전을 만드세요.',
        );
      const r = await c.query(
        `UPDATE block_units SET label = $3 WHERE id = $1 AND block_version_id = $2`,
        [unitId, id, body.label],
      );
      if (!r.rowCount) throw errors.notFound('단위를 찾을 수 없습니다.');
      await c.query(`UPDATE block_versions SET revision = revision + 1 WHERE id = $1`, [id]);
      return (await loadBlockVersion(c, id))!;
    });
  });

  /** 단위 순서 변경 (초안만). unitIds는 전체 목록이어야 한다. */
  app.put('/api/v1/block-versions/:id/units/order', async (req) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = idParam.parse(req.params);
    const body = ReorderSetUnitsRequest.parse(req.body);
    return withTenantTx(app.pool, tenantOf(p), async (c) => {
      const cur = await lockDraft(c, id);
      if (cur.status !== 'DRAFT')
        throw new AppError(
          'INVALID_TRANSITION',
          '게시된 세트는 바꿀 수 없습니다. 새 버전을 만드세요.',
        );
      assertRevision(cur.revision, body.expectedRevision);
      const existing = await c.query<{ id: string }>(
        `SELECT id FROM block_units WHERE block_version_id = $1 ORDER BY ordinal`,
        [id],
      );
      const have = existing.rows.map((r) => r.id).sort();
      const want = [...body.unitIds].sort();
      if (have.length !== want.length || have.some((x, i) => x !== want[i]))
        throw errors.validation({ unitIds: body.unitIds }, '단위 목록이 세트와 다릅니다.');
      // unique(block_version_id, ordinal)는 즉시 검사되고 ordinal >= 0이므로 큰 오프셋을 거쳐 두 단계로 옮긴다
      for (let i = 0; i < body.unitIds.length; i++)
        await c.query(`UPDATE block_units SET ordinal = $2 WHERE id = $1`, [
          body.unitIds[i],
          i + 100000,
        ]);
      for (let i = 0; i < body.unitIds.length; i++)
        await c.query(`UPDATE block_units SET ordinal = $2 WHERE id = $1`, [body.unitIds[i], i]);
      await c.query(`UPDATE block_versions SET revision = revision + 1 WHERE id = $1`, [id]);
      return (await loadBlockVersion(c, id))!;
    });
  });

  /** 단위 삭제 (초안만). 정답 문서·획도 함께 지운다. 페이지 원본은 남긴다(다른 세트가 쓸 수 있다). */
  app.delete('/api/v1/block-versions/:id/units/:unitId', async (req) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id, unitId } = unitParam.parse(req.params);
    return withTenantTx(app.pool, tenantOf(p), async (c) => {
      const cur = await lockDraft(c, id);
      if (cur.status !== 'DRAFT')
        throw new AppError(
          'INVALID_TRANSITION',
          '게시된 세트는 바꿀 수 없습니다. 새 버전을 만드세요.',
        );
      const u = await c.query<{ ink_document_id: string | null }>(
        `SELECT ak.ink_document_id FROM block_units bu LEFT JOIN answer_keys ak ON ak.unit_id = bu.id
          WHERE bu.id = $1 AND bu.block_version_id = $2`,
        [unitId, id],
      );
      if (!u.rows[0]) throw errors.notFound('단위를 찾을 수 없습니다.');
      await c.query(`DELETE FROM answer_keys WHERE unit_id = $1`, [unitId]);
      await c.query(`DELETE FROM unit_problems WHERE unit_id = $1`, [unitId]);
      await c.query(`DELETE FROM block_units WHERE id = $1`, [unitId]);
      const doc = u.rows[0].ink_document_id;
      if (doc) {
        await c.query(`DELETE FROM ink_operations WHERE document_id = $1`, [doc]);
        await c.query(`DELETE FROM ink_layers WHERE document_id = $1`, [doc]);
        await c.query(`DELETE FROM ink_documents WHERE id = $1`, [doc]);
      }
      // 남은 단위의 순서를 0부터 다시 매긴다
      await c.query(
        `UPDATE block_units SET ordinal = ordinal + 100000 WHERE block_version_id = $1`,
        [id],
      );
      await c.query(
        `UPDATE block_units u SET ordinal = x.rn - 1
           FROM (SELECT id, row_number() OVER (ORDER BY ordinal) AS rn FROM block_units WHERE block_version_id = $1) x
          WHERE u.id = x.id`,
        [id],
      );
      await c.query(`UPDATE block_versions SET revision = revision + 1 WHERE id = $1`, [id]);
      await audit(c, {
        academyId: p.academyId,
        actorKind: 'MEMBER',
        actorId: p.membershipId,
        action: 'set.unit.remove',
        targetType: 'block_version',
        targetId: id,
        payload: { unitId },
      });
      return (await loadBlockVersion(c, id))!;
    });
  });
}
