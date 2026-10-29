import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  ASSET_LIMITS,
  AssetFailRequest,
  UploadIntentRequest,
  type AssetAccessResponse,
  type AssetDto,
  type AssetKind,
  type AssetStatus,
  type UploadIntentResponse,
} from '@chakchak/contracts';
import { requireMember } from '../auth/plugin.js';
import { tenantOf } from '../auth/principal.js';
import { withTenantTx } from '../db/tenant.js';
import { AppError, errors } from '../errors.js';
import { audit } from '../lib/audit.js';
import { magicMatches, objectKeyFor } from '../storage/s3.js';

const idParam = z.object({ id: z.uuid() });

interface AssetRow {
  id: string;
  kind: AssetKind;
  object_key: string;
  mime: string;
  size_bytes: string | number;
  status: AssetStatus;
  failure_reason: string | null;
  created_at: Date;
}

export function assetDto(r: AssetRow): AssetDto {
  return {
    id: r.id,
    kind: r.kind,
    mime: r.mime,
    sizeBytes: Number(r.size_bytes),
    status: r.status,
    failureReason: r.failure_reason,
    createdAt: r.created_at.toISOString(),
  };
}

const ASSET_COLS = 'id, kind, object_key, mime, size_bytes, status, failure_reason, created_at';

export async function assetRoutes(app: FastifyInstance): Promise<void> {
  /** 10 §4.4: 종류·크기 검증 → UPLOADING 행 → presigned PUT(5분) */
  app.post('/api/v1/assets/upload-intents', async (req, reply) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const body = UploadIntentRequest.parse(req.body);
    const limit = ASSET_LIMITS[body.kind];
    if (!limit.mimes.includes(body.mime)) {
      throw errors.validation(
        { allowed: limit.mimes },
        body.kind === 'TEXTBOOK_PDF'
          ? 'PDF 파일만 교재로 등록할 수 있습니다.'
          : body.kind === 'VIDEO'
            ? 'MP4 또는 WebM 영상 파일만 올릴 수 있습니다.'
            : '지원하지 않는 이미지 형식입니다.',
      );
    }
    if (body.sizeBytes > limit.maxBytes) {
      throw new AppError(
        'PAYLOAD_TOO_LARGE',
        `파일이 너무 큽니다. 최대 ${Math.round(limit.maxBytes / 1024 / 1024)}MB까지 올릴 수 있습니다.`,
        { details: { maxBytes: limit.maxBytes } },
      );
    }
    const assetId = randomUUID();
    const key = objectKeyFor(p.academyId, body.kind, assetId, body.mime);
    await withTenantTx(app.pool, tenantOf(p), async (c) => {
      await c.query(
        `INSERT INTO assets (id, academy_id, kind, object_key, mime, size_bytes, status, created_by_membership_id)
         VALUES ($1, $2, $3, $4, $5, $6, 'UPLOADING', $7)`,
        [assetId, p.academyId, body.kind, key, body.mime, body.sizeBytes, p.membershipId],
      );
    });
    const signed = await app.storage.presignPut(key, body.mime);
    const res: UploadIntentResponse = {
      assetId,
      method: 'PUT',
      uploadUrl: signed.url,
      headers: signed.headers,
      expiresAt: signed.expiresAt.toISOString(),
    };
    return reply.status(201).send(res);
  });

  /** 서버가 실제 객체를 확인한다: 존재·크기 일치·매직 넘버·sha256. 통과하면 READY, 아니면 FAILED. */
  app.post('/api/v1/assets/:id/complete', async (req) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = idParam.parse(req.params);
    return withTenantTx(app.pool, tenantOf(p), async (c) => {
      const r = await c.query<AssetRow>(
        `SELECT ${ASSET_COLS} FROM assets WHERE id = $1 FOR UPDATE`,
        [id],
      );
      const a = r.rows[0];
      if (!a) throw errors.notFound('업로드 정보를 찾을 수 없습니다.');
      if (a.status !== 'UPLOADING') return assetDto(a); // 재호출은 현재 상태를 그대로 돌려준다

      const head = await app.storage.head(a.object_key);
      if (!head) {
        throw new AppError('FILE_NOT_READY', '파일 업로드가 아직 끝나지 않았습니다.', {
          retryable: true,
        });
      }
      let failure: string | null = null;
      let sha: string | null = null;
      if (head.size !== Number(a.size_bytes)) {
        failure = `업로드된 크기(${head.size})가 신고한 크기(${a.size_bytes})와 다릅니다.`;
      } else {
        const info = await app.storage.inspect(a.object_key);
        if (!magicMatches(a.mime, info.head)) failure = '파일 내용이 신고한 형식과 다릅니다.';
        else sha = info.sha256;
      }
      const upd = await c.query<AssetRow>(
        `UPDATE assets SET status = $2, failure_reason = $3, sha256 = $4 WHERE id = $1 RETURNING ${ASSET_COLS}`,
        [id, failure ? 'FAILED' : 'READY', failure, sha],
      );
      await audit(c, {
        academyId: p.academyId,
        actorKind: 'MEMBER',
        actorId: p.membershipId,
        action: failure ? 'asset.failed' : 'asset.ready',
        targetType: 'asset',
        targetId: id,
        payload: { kind: a.kind, sizeBytes: Number(a.size_bytes) },
      });
      return assetDto(upd.rows[0]!);
    });
  });

  /** 클라이언트가 렌더할 수 없는 파일(암호·손상 PDF)을 FAILED로 표시한다. 이미 자료에 연결된 파일은 바꿀 수 없다. */
  app.post('/api/v1/assets/:id/fail', async (req) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = idParam.parse(req.params);
    const body = AssetFailRequest.parse(req.body);
    return withTenantTx(app.pool, tenantOf(p), async (c) => {
      const r = await c.query<AssetRow>(
        `SELECT ${ASSET_COLS} FROM assets WHERE id = $1 FOR UPDATE`,
        [id],
      );
      const a = r.rows[0];
      if (!a) throw errors.notFound('업로드 정보를 찾을 수 없습니다.');
      if (a.status === 'FAILED') return assetDto(a);
      const used = await c.query(
        `SELECT 1 FROM textbook_versions WHERE source_pdf_asset_id = $1
         UNION ALL SELECT 1 FROM problem_sources WHERE crop_asset_id = $1
         UNION ALL SELECT 1 FROM block_units WHERE background_asset_id = $1
         UNION ALL SELECT 1 FROM block_versions WHERE config -> 'source' ->> 'assetId' = $1::text LIMIT 1`,
        [id],
      );
      if (used.rowCount) {
        throw new AppError(
          'INVALID_TRANSITION',
          '이미 자료에 연결된 파일은 실패로 바꿀 수 없습니다.',
        );
      }
      const upd = await c.query<AssetRow>(
        `UPDATE assets SET status = 'FAILED', failure_reason = $2 WHERE id = $1 RETURNING ${ASSET_COLS}`,
        [id, `클라이언트 판정: ${body.reason}`],
      );
      return assetDto(upd.rows[0]!);
    });
  });

  app.get('/api/v1/assets/:id', async (req) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = idParam.parse(req.params);
    return withTenantTx(app.pool, tenantOf(p), async (c) => {
      const r = await c.query<AssetRow>(`SELECT ${ASSET_COLS} FROM assets WHERE id = $1`, [id]);
      if (!r.rows[0]) throw errors.notFound();
      return assetDto(r.rows[0]);
    });
  });

  /**
   * 권한 재검증 후 2분 presigned GET.
   *  - 교사·원장: 자기 학원의 READY asset 전부.
   *  - 학생: 자신에게 배정된 unit의 문제 이미지(PROBLEM_CROP)와 배정된 동영상 블록의 영상(VIDEO)만.
   *    원본 PDF·정답 이미지는 불가.
   */
  app.get('/api/v1/assets/:id/access', async (req) => {
    const principal = req.principal;
    if (!principal || principal.kind === 'DEVICE')
      throw errors.unauthenticated('학생이 할당된 태블릿 또는 교사만 자료를 열 수 있습니다.');
    const { id } = idParam.parse(req.params);
    const row = await withTenantTx(app.pool, tenantOf(principal), async (c) => {
      if (principal.kind === 'MEMBER') {
        const r = await c.query<AssetRow>(
          `SELECT ${ASSET_COLS} FROM assets WHERE id = $1 AND status = 'READY'`,
          [id],
        );
        return r.rows[0] ?? null;
      }
      const r = await c.query<AssetRow>(
        `SELECT DISTINCT a.id, a.kind, a.object_key, a.mime, a.size_bytes, a.status, a.failure_reason, a.created_at
           FROM assets a
           JOIN block_units bu ON bu.background_asset_id = a.id
           JOIN unit_executions ue ON ue.block_unit_id = bu.id
           JOIN block_executions be ON be.id = ue.block_execution_id
           JOIN session_students ss ON ss.id = be.session_student_id
          WHERE a.id = $1 AND a.kind = 'PROBLEM_CROP' AND a.status = 'READY' AND ss.student_id = $2
         UNION
         SELECT DISTINCT a.id, a.kind, a.object_key, a.mime, a.size_bytes, a.status, a.failure_reason, a.created_at
           FROM assets a
           JOIN block_versions bv ON bv.config -> 'source' ->> 'assetId' = a.id::text
           JOIN block_executions be ON be.block_version_id = bv.id
           JOIN session_students ss ON ss.id = be.session_student_id
          WHERE a.id = $1 AND a.kind = 'VIDEO' AND a.status = 'READY' AND ss.student_id = $2`,
        [id, principal.studentId],
      );
      return r.rows[0] ?? null;
    });
    if (!row) throw errors.notFound('열람할 수 있는 자료가 아닙니다.');
    const signed = await app.storage.presignGet(row.object_key);
    const res: AssetAccessResponse = {
      url: signed.url,
      expiresAt: signed.expiresAt.toISOString(),
      mime: row.mime,
    };
    return res;
  });
}
