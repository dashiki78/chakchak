import type { FastifyInstance } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import {
  InkOperationsRequest,
  type InkLayerKind,
  type InkOperationsAck,
  type InkSnapshotResponse,
  type UnitExecutionStatus,
} from '@chakchak/contracts';
import { isInkWritable } from '@chakchak/domain';
import { tenantOf, type MemberPrincipal, type StudentPrincipal } from '../auth/principal.js';

type ActorPrincipal = MemberPrincipal | StudentPrincipal;
import { withTenantTx } from '../db/tenant.js';
import { AppError, errors } from '../errors.js';
import { hasVisibleStrokes, loadOps } from '../ink/ops.js';

const docParam = z.object({ documentId: z.uuid() });
const snapshotQuery = z.object({ afterSeq: z.coerce.number().int().nonnegative().default(0) });

interface DocRow {
  id: string;
  purpose: 'ANSWER' | 'ATTEMPT';
  logical_width: number;
  logical_height: number;
  background_asset_id: string | null;
  latest_seq: string;
}

interface LayerRow {
  id: string;
  layer_kind: InkLayerKind;
  owner_student_id: string | null;
  owner_membership_id: string | null;
}

/** ATTEMPT 문서가 속한 수행. 현재 시도의 문서인지, 어떤 학생의 것인지, 어떤 상태인지. */
interface AttemptCtx {
  unit_execution_id: string;
  student_id: string;
  status: UnitExecutionStatus;
  is_current: boolean;
  block_execution_id: string;
}

async function attemptContext(client: PoolClient, documentId: string): Promise<AttemptCtx | null> {
  const r = await client.query<AttemptCtx>(
    `SELECT ue.id AS unit_execution_id, ss.student_id, ue.status, (ue.current_attempt_id = a.id) AS is_current,
            ue.block_execution_id
       FROM attempts a
       JOIN unit_executions ue ON ue.id = a.unit_execution_id
       JOIN block_executions be ON be.id = ue.block_execution_id
       JOIN session_students ss ON ss.id = be.session_student_id
      WHERE a.ink_document_id = $1`,
    [documentId],
  );
  return r.rows[0] ?? null;
}

/**
 * 정답 문서 쓰기 가능 여부: 연결된 블록 버전이 DRAFT여야 한다. 게시된 정답은 불변(BLK-02).
 */
async function answerDocWritable(client: PoolClient, documentId: string): Promise<boolean> {
  const r = await client.query<{ status: string }>(
    `SELECT bv.status FROM answer_keys ak
       JOIN block_units u ON u.id = ak.unit_id
       JOIN block_versions bv ON bv.id = u.block_version_id
      WHERE ak.ink_document_id = $1`,
    [documentId],
  );
  return r.rows.every((x) => x.status === 'DRAFT');
}

/**
 * 읽기 권한. 교사·원장: 학원 내 모든 문서. 학생: 자신의 시도 문서만(AUTH-02). 정답 문서는 학생에게 닫혀 있다.
 */
async function assertCanRead(
  client: PoolClient,
  p: ActorPrincipal,
  doc: DocRow,
): Promise<AttemptCtx | null> {
  if (doc.purpose === 'ATTEMPT') {
    const ctx = await attemptContext(client, doc.id);
    if (p.kind === 'STUDENT' && (!ctx || ctx.student_id !== p.studentId))
      throw errors.notFound('필기 문서를 찾을 수 없습니다.');
    return ctx;
  }
  if (p.kind === 'STUDENT') throw errors.notFound('필기 문서를 찾을 수 없습니다.');
  return null;
}

/**
 * 쓰기 권한과 잠금.
 *  - ANSWER 문서: 교사·원장이 ANSWER 레이어에, 블록이 DRAFT일 때만.
 *  - ATTEMPT 문서: 학생은 자신의 STUDENT 레이어에, 현재 시도이고 풀이 가능한 상태일 때만.
 *    교사는 TEACHER 레이어(첨삭, M4)에 언제든.
 */
async function assertCanWrite(
  client: PoolClient,
  p: ActorPrincipal,
  doc: DocRow,
  layer: LayerRow,
  ctx: AttemptCtx | null,
): Promise<void> {
  if (doc.purpose === 'ANSWER') {
    if (p.kind !== 'MEMBER' || layer.layer_kind !== 'ANSWER')
      throw errors.forbidden('이 레이어에 쓸 수 없습니다.');
    if (!(await answerDocWritable(client, doc.id)))
      throw new AppError(
        'INVALID_TRANSITION',
        '게시된 정답은 수정할 수 없습니다. 새 버전을 만드세요.',
      );
    return;
  }
  if (p.kind === 'MEMBER') {
    if (layer.layer_kind !== 'TEACHER')
      throw errors.forbidden('교사는 첨삭 레이어에만 쓸 수 있습니다.');
    return;
  }
  if (layer.layer_kind !== 'STUDENT' || layer.owner_student_id !== p.studentId)
    throw errors.forbidden('자신의 필기 레이어에만 쓸 수 있습니다.');
  if (!ctx || !ctx.is_current)
    throw new AppError('INVALID_TRANSITION', '이전 시도의 필기는 바꿀 수 없습니다.');
  if (!isInkWritable(ctx.status))
    throw new AppError(
      'INVALID_TRANSITION',
      ctx.status === 'SELF_CHECK'
        ? '채점 중에는 필기를 바꿀 수 없습니다.'
        : ctx.status === 'AWAITING_REVIEW'
          ? '선생님 확인을 기다리는 동안에는 필기를 바꿀 수 없습니다.'
          : '완료된 문제입니다.',
    );
}

export async function inkRoutes(app: FastifyInstance): Promise<void> {
  /** 06 §4와 같은 payload의 HTTP 전송. 영속 후 ACK. operationId 중복은 건너뛰고 duplicates로 알린다. */
  app.post('/api/v1/ink/:documentId/operations', async (req) => {
    const p = req.principal;
    if (!p || p.kind === 'DEVICE') throw errors.unauthenticated();
    const { documentId } = docParam.parse(req.params);
    const body = InkOperationsRequest.parse(req.body);
    return withTenantTx(app.pool, tenantOf(p), async (c): Promise<InkOperationsAck> => {
      const d = await c.query<DocRow>(
        `SELECT id, purpose, logical_width, logical_height, background_asset_id, latest_seq
           FROM ink_documents WHERE id = $1 FOR UPDATE`,
        [documentId],
      );
      const doc = d.rows[0];
      if (!doc) throw errors.notFound('필기 문서를 찾을 수 없습니다.');
      const ctx = await assertCanRead(c, p, doc);
      const l = await c.query<LayerRow>(
        `SELECT id, layer_kind, owner_student_id, owner_membership_id FROM ink_layers WHERE id = $1 AND document_id = $2`,
        [body.layerId, documentId],
      );
      if (!l.rows[0])
        throw errors.validation({ layerId: body.layerId }, '레이어가 문서와 맞지 않습니다.');
      await assertCanWrite(c, p, doc, l.rows[0], ctx);

      const ids = body.operations.map((o) => o.operationId);
      const existing = await c.query<{ operation_id: string }>(
        `SELECT operation_id FROM ink_operations WHERE document_id = $1 AND operation_id = ANY($2::uuid[])`,
        [documentId, ids],
      );
      const dup = new Set(existing.rows.map((r) => r.operation_id));
      let seq = Number(doc.latest_seq);
      const accepted: string[] = [];
      for (const op of body.operations) {
        if (dup.has(op.operationId)) continue;
        seq += 1;
        try {
          await c.query(
            `INSERT INTO ink_operations (academy_id, document_id, server_seq, layer_id, operation_id, client_id, client_seq, operation_type, stroke_id, chunk_index, payload)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
            [
              p.academyId,
              documentId,
              seq,
              body.layerId,
              op.operationId,
              body.clientId,
              op.clientSeq,
              op.type,
              op.strokeId,
              op.type === 'STROKE_CHUNK' ? op.chunkIndex : null,
              JSON.stringify(op.payload),
            ],
          );
        } catch (e) {
          if ((e as { code?: string }).code === '23505') {
            throw new AppError(
              'IDEMPOTENCY_CONFLICT',
              '같은 clientSeq로 다른 operation이 이미 저장되어 있습니다. 서버 상태를 다시 불러오세요.',
              { details: { operationId: op.operationId, clientSeq: op.clientSeq } },
            );
          }
          throw e;
        }
        accepted.push(op.operationId);
      }
      const upd = await c.query<{ updated_at: Date }>(
        `UPDATE ink_documents SET latest_seq = $2, revision = revision + 1 WHERE id = $1 RETURNING updated_at`,
        [documentId, seq],
      );
      if (doc.purpose === 'ANSWER' && accepted.length) {
        const has = hasVisibleStrokes(await loadOps(c, documentId));
        await c.query(
          `UPDATE answer_keys SET status = $2 WHERE ink_document_id = $1 AND status <> 'FIXED'`,
          [documentId, has ? 'DRAFT' : 'EMPTY'],
        );
      }
      // 첫 획: READY → SOLVING, 블록 ACTIVE (02 §4)
      if (
        doc.purpose === 'ATTEMPT' &&
        accepted.length &&
        ctx &&
        ctx.status === 'READY' &&
        p.kind === 'STUDENT'
      ) {
        await c.query(
          `UPDATE unit_executions SET status = 'SOLVING', started_at = COALESCE(started_at, now()), revision = revision + 1
            WHERE id = $1 AND status = 'READY'`,
          [ctx.unit_execution_id],
        );
        await c.query(
          `UPDATE block_executions SET status = 'ACTIVE', started_at = COALESCE(started_at, now()), revision = revision + 1
            WHERE id = $1 AND status = 'NOT_STARTED'`,
          [ctx.block_execution_id],
        );
      }
      return {
        accepted,
        duplicates: [...dup],
        serverSeq: seq,
        committedAt: upd.rows[0]!.updated_at.toISOString(),
      };
    });
  });

  app.get('/api/v1/ink/:documentId/snapshot', async (req) => {
    const p = req.principal;
    if (!p || p.kind === 'DEVICE') throw errors.unauthenticated();
    const { documentId } = docParam.parse(req.params);
    const { afterSeq } = snapshotQuery.parse(req.query);
    return withTenantTx(app.pool, tenantOf(p), async (c): Promise<InkSnapshotResponse> => {
      const d = await c.query<DocRow>(
        `SELECT id, purpose, logical_width, logical_height, background_asset_id, latest_seq FROM ink_documents WHERE id = $1`,
        [documentId],
      );
      const doc = d.rows[0];
      if (!doc) throw errors.notFound('필기 문서를 찾을 수 없습니다.');
      const ctx = await assertCanRead(c, p, doc);
      const layers = await c.query<{ id: string; layer_kind: InkLayerKind }>(
        `SELECT id, layer_kind FROM ink_layers WHERE document_id = $1 ORDER BY created_at`,
        [documentId],
      );
      let writable = false;
      if (doc.purpose === 'ANSWER')
        writable = p.kind === 'MEMBER' && (await answerDocWritable(c, documentId));
      else if (p.kind === 'STUDENT')
        writable = !!ctx && ctx.is_current && isInkWritable(ctx.status);
      else writable = true; // 교사 첨삭 레이어(M4)
      return {
        documentId,
        purpose: doc.purpose,
        logicalWidth: doc.logical_width,
        logicalHeight: doc.logical_height,
        backgroundAssetId: doc.background_asset_id,
        latestSeq: Number(doc.latest_seq),
        writable,
        layers: layers.rows.map((x) => ({ id: x.id, kind: x.layer_kind })),
        operations: await loadOps(c, documentId, { afterSeq }),
      };
    });
  });
}
