import type { PoolClient } from 'pg';
import type {
  InkLayerKind,
  InkOperationsAck,
  InkOperationsRequest,
  ServerInkOperation,
  UnitExecutionStatus,
} from '@chakchak/contracts';
import { isInkWritable } from '@chakchak/domain';
import type { MemberPrincipal, StudentPrincipal } from '../auth/principal.js';
import { AppError, errors } from '../errors.js';
import { hasVisibleStrokes, loadOps } from './ops.js';
import { acquireLease, type LeaseRow } from './lease.js';
import { markExposure } from '../fallback/service.js';

export type ActorPrincipal = MemberPrincipal | StudentPrincipal;

export interface DocRow {
  id: string;
  purpose: 'ANSWER' | 'ATTEMPT';
  logical_width: number;
  logical_height: number;
  background_asset_id: string | null;
  latest_seq: string;
}

export interface LayerRow {
  id: string;
  layer_kind: InkLayerKind;
  owner_student_id: string | null;
  owner_membership_id: string | null;
}

export async function loadLayer(
  client: PoolClient,
  documentId: string,
  layerId: string,
): Promise<LayerRow | null> {
  const l = await client.query<LayerRow>(
    `SELECT id, layer_kind, owner_student_id, owner_membership_id FROM ink_layers WHERE id = $1 AND document_id = $2`,
    [layerId, documentId],
  );
  return l.rows[0] ?? null;
}

/**
 * 교사의 첨삭 레이어(ATTEMPT 문서, 교사 1명당 하나). 없으면 만든다.
 * 학생 레이어와 분리돼 있어 학생 지우개가 닿지 않고(INK-02), 작성자를 색·이름으로 구분할 수 있다.
 */
export async function ensureTeacherLayer(
  client: PoolClient,
  p: MemberPrincipal,
  doc: DocRow,
): Promise<{ layer: LayerRow; created: boolean }> {
  if (doc.purpose !== 'ATTEMPT')
    throw new AppError('INVALID_TRANSITION', '첨삭 레이어는 학생 풀이 문서에만 만들 수 있습니다.');
  const cur = await client.query<LayerRow>(
    `SELECT id, layer_kind, owner_student_id, owner_membership_id FROM ink_layers
      WHERE document_id = $1 AND layer_kind = 'TEACHER' AND owner_membership_id = $2`,
    [doc.id, p.membershipId],
  );
  if (cur.rows[0]) return { layer: cur.rows[0], created: false };
  const ins = await client.query<LayerRow>(
    `INSERT INTO ink_layers (academy_id, document_id, layer_kind, owner_membership_id)
     VALUES ($1, $2, 'TEACHER', $3) RETURNING id, layer_kind, owner_student_id, owner_membership_id`,
    [p.academyId, doc.id, p.membershipId],
  );
  return { layer: ins.rows[0]!, created: true };
}

/** ATTEMPT 문서가 속한 수행. 현재 시도의 문서인지, 어떤 학생의 것인지, 어떤 상태인지. */
export interface AttemptCtx {
  unit_execution_id: string;
  student_id: string;
  session_id: string;
  status: UnitExecutionStatus;
  is_current: boolean;
  block_execution_id: string;
}

export async function attemptContext(
  client: PoolClient,
  documentId: string,
): Promise<AttemptCtx | null> {
  const r = await client.query<AttemptCtx>(
    `SELECT ue.id AS unit_execution_id, ss.student_id, ss.session_id, ue.status, (ue.current_attempt_id = a.id) AS is_current,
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

/** 정답 문서 쓰기 가능 여부: 연결된 블록 버전이 DRAFT여야 한다. 게시된 정답은 불변(BLK-02). */
export async function answerDocWritable(client: PoolClient, documentId: string): Promise<boolean> {
  const r = await client.query<{ status: string }>(
    `SELECT bv.status FROM answer_keys ak
       JOIN block_units u ON u.id = ak.unit_id
       JOIN block_versions bv ON bv.id = u.block_version_id
      WHERE ak.ink_document_id = $1`,
    [documentId],
  );
  return r.rows.every((x) => x.status === 'DRAFT');
}

export async function loadDoc(
  client: PoolClient,
  documentId: string,
  lock = false,
): Promise<DocRow | null> {
  const d = await client.query<DocRow>(
    `SELECT id, purpose, logical_width, logical_height, background_asset_id, latest_seq
       FROM ink_documents WHERE id = $1${lock ? ' FOR UPDATE' : ''}`,
    [documentId],
  );
  return d.rows[0] ?? null;
}

/**
 * 읽기 권한. 교사·원장: 학원 내 모든 문서. 학생: 자신의 시도 문서만(AUTH-02). 정답 문서는 학생에게 닫혀 있다.
 * 타 학원 문서는 RLS로 보이지 않아 NOT_FOUND.
 */
export async function assertCanRead(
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

/** 구독 권한 검사용: 문서가 보이고 읽을 수 있으면 true, 아니면 NOT_FOUND. */
export async function assertCanReadDocument(
  client: PoolClient,
  p: ActorPrincipal,
  documentId: string,
): Promise<DocRow> {
  const doc = await loadDoc(client, documentId);
  if (!doc) throw errors.notFound('필기 문서를 찾을 수 없습니다.');
  await assertCanRead(client, p, doc);
  return doc;
}

/**
 * 쓰기 권한과 잠금.
 *  - ANSWER 문서: 교사·원장이 ANSWER 레이어에, 블록이 DRAFT일 때만.
 *  - ATTEMPT 문서: 학생은 자신의 STUDENT 레이어에, 현재 시도이고 풀이 가능한 상태일 때만.
 *    교사는 TEACHER 레이어(첨삭)에 언제든.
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
    if (layer.owner_membership_id !== p.membershipId)
      throw errors.forbidden('다른 교사의 첨삭 레이어에는 쓸 수 없습니다.');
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

/** lease 요청 등 op 없이 쓰기 권한만 확인할 때. 문서·레이어·권한을 모두 검사하고 레이어를 돌려준다. */
export async function assertCanWriteLayer(
  client: PoolClient,
  p: ActorPrincipal,
  documentId: string,
  layerId: string,
): Promise<{ doc: DocRow; layer: LayerRow; ctx: AttemptCtx | null }> {
  const doc = await loadDoc(client, documentId);
  if (!doc) throw errors.notFound('필기 문서를 찾을 수 없습니다.');
  const ctx = await assertCanRead(client, p, doc);
  const layer = await loadLayer(client, documentId, layerId);
  if (!layer) throw errors.validation({ layerId }, '레이어가 문서와 맞지 않습니다.');
  await assertCanWrite(client, p, doc, layer, ctx);
  return { doc, layer, ctx };
}

/**
 * 다른 레이어의 획을 건드리는 op를 거부한다 (INK-02: 학생 지우개는 원본·교사 첨삭을 지우지 않는다).
 * CHUNK/END/DELETE/RESTORE의 strokeId가 이미 저장된 획이면 그 획의 레이어가 body.layerId와 같아야 한다.
 * 같은 요청 안에서 ADD되는 획은 아직 없으므로 통과한다.
 */
async function assertStrokesBelongToLayer(
  client: PoolClient,
  documentId: string,
  layerId: string,
  ops: InkOperationsRequest['operations'],
): Promise<void> {
  const ids = [...new Set(ops.filter((o) => o.type !== 'STROKE_ADD').map((o) => o.strokeId))];
  if (!ids.length) return;
  const r = await client.query<{ stroke_id: string }>(
    `SELECT DISTINCT stroke_id FROM ink_operations
      WHERE document_id = $1 AND stroke_id = ANY($2::uuid[]) AND operation_type = 'STROKE_ADD' AND layer_id <> $3`,
    [documentId, ids, layerId],
  );
  if (r.rows.length) throw errors.forbidden('다른 작성자의 획은 지우거나 바꿀 수 없습니다.');
}

export interface ApplyResult {
  ack: InkOperationsAck;
  /** 구독자에게 방송할 op (server_seq 포함). 중복은 제외 */
  broadcast: ServerInkOperation[];
  layerKind: InkLayerKind;
  purpose: 'ANSWER' | 'ATTEMPT';
  ctx: AttemptCtx | null;
  /** 이번 전송으로 단위가 READY→SOLVING으로 바뀌었는지 (activity.changed 방송용) */
  startedUnit: boolean;
  /** 이 쓰기로 갱신된 lease. 보유자가 바뀌었으면 leaseChanged가 true (ink.lease_changed 방송용) */
  lease: LeaseRow;
  leaseChanged: boolean;
}

/**
 * HTTP와 WebSocket이 공유하는 op 적용. 권한·잠금 검사 → 중복 제거 → 영속 → latest_seq 갱신 → 첫 획 전이.
 * 호출자는 학원 트랜잭션 안에서 부르고, 커밋 뒤 broadcast를 방송한다.
 */
export async function applyInkOperations(
  client: PoolClient,
  p: ActorPrincipal,
  documentId: string,
  body: InkOperationsRequest,
): Promise<ApplyResult> {
  const doc = await loadDoc(client, documentId, true);
  if (!doc) throw errors.notFound('필기 문서를 찾을 수 없습니다.');
  const ctx = await assertCanRead(client, p, doc);
  const layer = await loadLayer(client, documentId, body.layerId);
  if (!layer) throw errors.validation({ layerId: body.layerId }, '레이어가 문서와 맞지 않습니다.');
  await assertCanWrite(client, p, doc, layer, ctx);
  await assertStrokesBelongToLayer(client, documentId, body.layerId, body.operations);
  // 작성 lease: 다른 기기가 유효하게 쓰고 있으면 409. 아니면 이 기기로 갱신 (INK-06)
  const lease = await acquireLease(client, p, documentId, body.layerId, { takeover: false });

  const ids = body.operations.map((o) => o.operationId);
  const existing = await client.query<{ operation_id: string }>(
    `SELECT operation_id FROM ink_operations WHERE document_id = $1 AND operation_id = ANY($2::uuid[])`,
    [documentId, ids],
  );
  const dup = new Set(existing.rows.map((r) => r.operation_id));
  let seq = Number(doc.latest_seq);
  const accepted: string[] = [];
  const broadcast: ServerInkOperation[] = [];
  for (const op of body.operations) {
    if (dup.has(op.operationId)) continue;
    seq += 1;
    try {
      await client.query(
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
    broadcast.push({ ...op, serverSeq: seq, layerId: body.layerId } as ServerInkOperation);
  }
  const upd = await client.query<{ updated_at: Date }>(
    `UPDATE ink_documents SET latest_seq = $2, revision = revision + 1 WHERE id = $1 RETURNING updated_at`,
    [documentId, seq],
  );
  if (doc.purpose === 'ANSWER' && accepted.length) {
    const has = hasVisibleStrokes(await loadOps(client, documentId));
    await client.query(
      `UPDATE answer_keys SET status = $2 WHERE ink_document_id = $1 AND status <> 'FIXED'`,
      [documentId, has ? 'DRAFT' : 'EMPTY'],
    );
  }
  // 첫 획: READY → SOLVING, 블록 ACTIVE (02 §4)
  let startedUnit = false;
  if (
    doc.purpose === 'ATTEMPT' &&
    accepted.length &&
    ctx &&
    ctx.status === 'READY' &&
    p.kind === 'STUDENT'
  ) {
    await client.query(
      `UPDATE unit_executions SET status = 'SOLVING', started_at = COALESCE(started_at, now()), revision = revision + 1
        WHERE id = $1 AND status = 'READY'`,
      [ctx.unit_execution_id],
    );
    await client.query(
      `UPDATE block_executions SET status = 'ACTIVE', started_at = COALESCE(started_at, now()), revision = revision + 1
        WHERE id = $1 AND status = 'NOT_STARTED'`,
      [ctx.block_execution_id],
    );
    startedUnit = true;
    await markExposure(client, ctx.student_id, ctx.unit_execution_id, 'started');
  }
  return {
    ack: {
      accepted,
      duplicates: [...dup],
      serverSeq: seq,
      committedAt: upd.rows[0]!.updated_at.toISOString(),
      leaseId: lease.row.id,
      leaseExpiresAt: lease.row.expires_at.toISOString(),
    },
    broadcast,
    layerKind: layer.layer_kind,
    purpose: doc.purpose,
    ctx,
    startedUnit,
    lease: lease.row,
    leaseChanged: lease.changed,
  };
}
