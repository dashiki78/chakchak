import type { FastifyInstance } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import {
  BlockTeacherCommandRequest,
  CompleteUnitRequest,
  SelfCheckRequest,
  TeacherReviewRequest,
  VideoCompleteRequest,
  VideoConfig,
  VideoProgressRequest,
  type BlockActivityDto,
  type BlockCommandResponse,
  type BlockExecutionStatus,
  type BlockKind,
  type CurrentActivityResponse,
  type SelfResult,
  type TeacherResult,
  type UnitAnswerResponse,
  type UnitCommandResponse,
  type UnitExecutionDto,
  type UnitExecutionStatus,
  type UnitKind,
  type UnitPolicyDto,
} from '@chakchak/contracts';
import { InvalidTransition, isAnswerVisible, nextUnitStatus } from '@chakchak/domain';
import { requireMember, requireStudent } from '../auth/plugin.js';
import { tenantOf, type Principal } from '../auth/principal.js';
import { ensureCurrentAttempt, createAttempt } from '../db/attempts.js';
import { withTenantTx } from '../db/tenant.js';
import { AppError, errors } from '../errors.js';
import { audit } from '../lib/audit.js';
import { learningEvent } from '../lib/events.js';
import { idempotencyKeyOf, runIdempotent } from '../lib/idempotency.js';
import { loadOps } from '../ink/ops.js';
import { createOrGetRequest, resolveRequestsForUnit } from '../help/service.js';
import {
  completeIfFallback,
  loadActiveAssignment,
  markExposure,
  maybeAutoFallback,
  type OriginPointer,
} from '../fallback/service.js';
import { currentContext } from './help.js';

const execParam = z.object({ executionId: z.uuid() });
const blockParam = z.object({ id: z.uuid() });

// ---------------------------------------------------------------------------
// 조회
// ---------------------------------------------------------------------------

interface UnitRow {
  id: string;
  status: UnitExecutionStatus;
  teacher_result: TeacherResult;
  revision: string;
  current_attempt_id: string | null;
  block_execution_id: string;
  block_execution_status: string;
  session_id: string;
  session_student_id: string;
  student_id: string;
  label: string;
  unit_kind: UnitKind;
  logical_width: number;
  logical_height: number;
  background_asset_id: string | null;
  answer_mode: 'HANDWRITTEN' | 'TEACHER_DIRECT';
  progression_policy: UnitPolicyDto['progression'];
  wrong_policy: UnitPolicyDto['wrong'];
  teacher_check_rule: UnitPolicyDto['teacherCheck'];
  ak_status: string | null;
  answer_version: string | null;
  answer_doc_id: string | null;
}

const UNIT_SQL = `
  SELECT ue.id, ue.status, ue.teacher_result, ue.revision, ue.current_attempt_id, ue.block_execution_id,
         be.status AS block_execution_status, ss.session_id, ss.id AS session_student_id, ss.student_id,
         bu.label, bu.unit_kind, bu.logical_width, bu.logical_height, bu.background_asset_id, bu.answer_mode,
         COALESCE(pb.progression_policy, 'SELF_PROCEED') AS progression_policy,
         COALESCE(pb.wrong_policy, 'ALLOW_REVISE') AS wrong_policy,
         COALESCE(pb.teacher_check_rule, 'NONE') AS teacher_check_rule,
         ak.status AS ak_status, ak.answer_version, ak.ink_document_id AS answer_doc_id
    FROM unit_executions ue
    JOIN block_executions be ON be.id = ue.block_execution_id
    LEFT JOIN plan_blocks pb ON pb.id = be.plan_block_id -- 대체학습 수행은 계획 항목이 없다(기본 정책)
    JOIN session_students ss ON ss.id = be.session_student_id
    JOIN block_units bu ON bu.id = ue.block_unit_id
    LEFT JOIN answer_keys ak ON ak.unit_id = bu.id
   WHERE ue.id = $1`;

async function loadUnit(c: PoolClient, executionId: string, lock = false): Promise<UnitRow | null> {
  const r = await c.query<UnitRow>(lock ? `${UNIT_SQL} FOR UPDATE OF ue` : UNIT_SQL, [executionId]);
  return r.rows[0] ?? null;
}

/** 수행 DTO. 현재 시도가 없거나 문서가 없으면 만들어 붙인다(이전 시드 보정). */
async function unitDto(c: PoolClient, academyId: string, row: UnitRow): Promise<UnitExecutionDto> {
  const refs = await ensureCurrentAttempt(c, {
    academyId,
    unitExecutionId: row.id,
    studentId: row.student_id,
    logicalWidth: row.logical_width,
    logicalHeight: row.logical_height,
    backgroundAssetId: row.background_asset_id,
  });
  const a = await c.query<{
    self_result: SelfResult | null;
    completion_requested_at: Date | null;
    answer_revealed_at: Date | null;
    prev: string;
  }>(
    `SELECT self_result, completion_requested_at, answer_revealed_at,
            (SELECT count(*) FROM attempts x WHERE x.unit_execution_id = $2 AND x.id <> $1) AS prev
       FROM attempts WHERE id = $1`,
    [refs.attemptId, row.id],
  );
  const at = a.rows[0]!;
  return {
    executionId: row.id,
    label: row.label,
    unitKind: row.unit_kind,
    logicalWidth: row.logical_width,
    logicalHeight: row.logical_height,
    backgroundAssetId: row.background_asset_id,
    status: row.status,
    teacherResult: row.teacher_result,
    revision: Number(row.revision),
    policy: {
      progression: row.progression_policy,
      wrong: row.wrong_policy,
      teacherCheck: row.teacher_check_rule,
    },
    attempt: {
      id: refs.attemptId,
      attemptNo: refs.attemptNo,
      inkDocumentId: refs.inkDocumentId,
      layerId: refs.layerId,
      selfResult: at.self_result,
      completionRequestedAt: at.completion_requested_at?.toISOString() ?? null,
      answerRevealedAt: at.answer_revealed_at?.toISOString() ?? null,
    },
    previousAttempts: Number(at.prev),
  };
}

/**
 * 계획 순서상의 현재 활동 (대체학습 배정은 보지 않는다). 복귀 포인터·자동 배정 조건 판단에 쓴다.
 */
export async function loadPlanActivity(
  c: PoolClient,
  academyId: string,
  studentId: string,
): Promise<CurrentActivityResponse> {
  const s = await c.query<{
    session_student_id: string;
    session_id: string;
    local_date: string;
    status: 'SCHEDULED' | 'LIVE' | 'ENDED';
  }>(
    `SELECT ss.id AS session_student_id, ls.id AS session_id, ls.local_date::text AS local_date, ls.status
       FROM session_students ss JOIN lesson_sessions ls ON ls.id = ss.session_id
      WHERE ss.student_id = $1 AND ls.status <> 'ENDED'
      ORDER BY ls.local_date DESC, ls.starts_at DESC LIMIT 1`,
    [studentId],
  );
  const sess = s.rows[0];
  if (!sess) return { session: null, activity: null, outline: [] };

  const blocks = await c.query<{
    id: string;
    status: BlockExecutionStatus;
    revision: string;
    started_at: Date | null;
    title: string;
    kind: BlockKind;
    config: Record<string, unknown>;
    progress: Record<string, unknown>;
  }>(
    `SELECT be.id, be.status, be.revision, be.started_at, bv.title_snapshot AS title, bt.kind, bv.config, be.progress
       FROM block_executions be
       JOIN plan_blocks pb ON pb.id = be.plan_block_id
       JOIN block_versions bv ON bv.id = be.block_version_id
       JOIN block_templates bt ON bt.id = bv.template_id
      WHERE be.session_student_id = $1 ORDER BY pb.ordinal`,
    [sess.session_student_id],
  );
  const outline = blocks.rows.map((b) => ({
    blockExecutionId: b.id,
    blockKind: b.kind,
    blockTitle: b.title,
    status: b.status,
  }));
  const session = { id: sess.session_id, localDate: sess.local_date, status: sess.status };
  // 완료·이월된 블록은 건너뛴다 (02 §5 '강사의 명시적 이월')
  const idx = blocks.rows.findIndex((b) => b.status !== 'COMPLETED' && b.status !== 'DEFERRED');
  if (idx < 0) return { session, activity: null, outline };
  const cur = blocks.rows[idx]!;
  const base: BlockActivityDto = {
    blockExecutionId: cur.id,
    blockKind: cur.kind,
    blockTitle: cur.title,
    status: cur.status,
    revision: Number(cur.revision),
    position: { index: idx, total: blocks.rows.length },
    unit: null,
    unitPosition: null,
    concept: null,
    video: null,
    fallback: null,
  };
  if (cur.kind === 'CONCEPT') {
    const notes = typeof cur.config.studentNotes === 'string' ? cur.config.studentNotes : '';
    return {
      session,
      outline,
      activity: {
        ...base,
        concept: { studentNotes: notes || null, startedAt: cur.started_at?.toISOString() ?? null },
      },
    };
  }
  if (cur.kind === 'VIDEO') {
    const v = VideoConfig.safeParse(cur.config);
    if (!v.success || !v.data.source) return { session, outline, activity: base };
    const pos = typeof cur.progress.positionSec === 'number' ? cur.progress.positionSec : 0;
    const savedAt = typeof cur.progress.savedAt === 'string' ? cur.progress.savedAt : null;
    return {
      session,
      outline,
      activity: {
        ...base,
        video: {
          source: v.data.source,
          startSec: v.data.startSec,
          endSec: v.data.endSec,
          studentNotes: v.data.studentNotes || null,
          positionSec: pos,
          positionSavedAt: savedAt,
        },
      },
    };
  }
  const us = await c.query<{ id: string; status: string }>(
    `SELECT ue.id, ue.status FROM unit_executions ue JOIN block_units bu ON bu.id = ue.block_unit_id
      WHERE ue.block_execution_id = $1 ORDER BY bu.ordinal`,
    [cur.id],
  );
  const uidx = us.rows.findIndex((x) => x.status !== 'COMPLETED');
  if (uidx < 0) return { session, outline, activity: base };
  const row = (await loadUnit(c, us.rows[uidx]!.id))!;
  return {
    session,
    outline,
    activity: {
      ...base,
      unit: await unitDto(c, academyId, row),
      unitPosition: { index: uidx, total: us.rows.length },
    },
  };
}

/**
 * 학생의 현재 활동 (06 §2 /me/current-activity). 진행 중인 대체학습 배정이 있으면 그 단위가 현재 활동이고
 * (02 §7, 03 §7), 원래 계획 단위는 손대지 않은 채 fallback 메타에 원래 위치·질문을 함께 준다.
 */
export async function loadCurrentActivity(
  c: PoolClient,
  academyId: string,
  studentId: string,
): Promise<CurrentActivityResponse> {
  const plan = await loadPlanActivity(c, academyId, studentId);
  if (!plan.session) return plan;
  const ss = await c.query<{ id: string }>(
    `SELECT id FROM session_students WHERE session_id = $1 AND student_id = $2`,
    [plan.session.id, studentId],
  );
  if (!ss.rows[0]) return plan;
  const fa = await loadActiveAssignment(c, ss.rows[0].id);
  if (!fa || !fa.block_execution_id || !fa.unit_execution_id) return plan;
  const be = await c.query<{ status: BlockExecutionStatus; revision: string; kind: BlockKind }>(
    `SELECT be.status, be.revision, bt.kind FROM block_executions be
       JOIN block_versions bv ON bv.id = be.block_version_id JOIN block_templates bt ON bt.id = bv.template_id
      WHERE be.id = $1`,
    [fa.block_execution_id],
  );
  const b = be.rows[0];
  const row = await loadUnit(c, fa.unit_execution_id);
  if (!b || !row) return plan;
  const ptr = fa.resume_pointer as Partial<OriginPointer>;
  const outline = [
    ...plan.outline,
    {
      blockExecutionId: fa.block_execution_id,
      blockKind: b.kind,
      blockTitle: fa.block_title,
      status: b.status,
      fallback: true,
    },
  ];
  return {
    session: plan.session,
    outline,
    activity: {
      blockExecutionId: fa.block_execution_id,
      blockKind: b.kind,
      blockTitle: fa.block_title,
      status: b.status,
      revision: Number(b.revision),
      position: plan.activity?.position ?? {
        index: plan.outline.length,
        total: plan.outline.length,
      },
      unit: await unitDto(c, academyId, row),
      unitPosition: null,
      concept: null,
      video: null,
      fallback: {
        assignmentId: fa.id,
        kind: fa.kind,
        status: fa.status,
        originHelpRequestId: fa.origin_help_request_id,
        originBlockTitle: ptr.blockTitle ?? null,
        originUnitLabel: ptr.unitLabel ?? null,
        returnCommandId:
          fa.return_command_id && !fa.return_applied_at ? fa.return_command_id : null,
        startedAt: fa.started_at?.toISOString() ?? null,
      },
    },
  };
}

/** 복귀 포인터: 학생의 현재 계획 활동 (대체 배정 자체는 제외). */
export async function originPointer(
  c: PoolClient,
  academyId: string,
  studentId: string,
): Promise<OriginPointer> {
  const act = await loadPlanActivity(c, academyId, studentId);
  const a = act.activity;
  let inkLatestSeq: number | null = null;
  if (a?.unit) {
    const d = await c.query<{ latest_seq: string }>(
      `SELECT latest_seq FROM ink_documents WHERE id = $1`,
      [a.unit.attempt.inkDocumentId],
    );
    inkLatestSeq = d.rows[0] ? Number(d.rows[0].latest_seq) : null;
  }
  return {
    blockExecutionId: a?.blockExecutionId ?? null,
    unitExecutionId: a?.unit?.executionId ?? null,
    attemptId: a?.unit?.attempt.id ?? null,
    blockTitle: a?.blockTitle ?? null,
    unitLabel: a?.unit?.label ?? null,
    unitStatus: a?.unit?.status ?? null,
    inkLatestSeq,
  };
}

/**
 * 단위 상태가 바뀐 뒤의 대체학습 후처리: 완료 노출 기록, 대체 수행이 끝났으면 배정 COMPLETED,
 * 그래도 학생이 여전히 기다리는 중이면 다음 새 단위 자동 배정 (02 §7 후보 소진 규칙).
 * 돌려주는 값은 대체학습 상태가 바뀌었는지 (activity.changed reason=fallback 방송용).
 */
async function afterUnitChange(
  c: PoolClient,
  academyId: string,
  row: UnitRow,
  nextStatus: UnitExecutionStatus,
  blockCompleted: boolean,
): Promise<boolean> {
  if (nextStatus === 'COMPLETED') await markExposure(c, row.student_id, row.id, 'completed');
  if (!blockCompleted) return false;
  const done = await completeIfFallback(c, academyId, row.block_execution_id);
  if (!done) return false;
  const origin = await originPointer(c, academyId, row.student_id);
  await maybeAutoFallback(c, {
    academyId,
    sessionId: row.session_id,
    sessionStudentId: row.session_student_id,
    studentId: row.student_id,
    origin,
  });
  return true;
}

// ---------------------------------------------------------------------------
// 블록 수행 (단위 없는 블록: 개념 설명·동영상)
// ---------------------------------------------------------------------------

interface BlockExecRow {
  id: string;
  status: BlockExecutionStatus;
  revision: string;
  started_at: Date | null;
  completed_at: Date | null;
  progress: Record<string, unknown>;
  kind: BlockKind;
  session_id: string;
  student_id: string;
  unit_count: string;
}

async function loadBlockExec(
  c: PoolClient,
  id: string,
  lock = false,
): Promise<BlockExecRow | null> {
  const r = await c.query<BlockExecRow>(
    `SELECT be.id, be.status, be.revision, be.started_at, be.completed_at, be.progress, bt.kind,
            ss.session_id, ss.student_id,
            (SELECT count(*) FROM unit_executions ue WHERE ue.block_execution_id = be.id) AS unit_count
       FROM block_executions be
       JOIN block_versions bv ON bv.id = be.block_version_id
       JOIN block_templates bt ON bt.id = bv.template_id
       JOIN session_students ss ON ss.id = be.session_student_id
      WHERE be.id = $1${lock ? ' FOR UPDATE OF be' : ''}`,
    [id],
  );
  return r.rows[0] ?? null;
}

function blockResponse(row: BlockExecRow): BlockCommandResponse {
  return {
    blockExecutionId: row.id,
    status: row.status,
    revision: Number(row.revision),
    startedAt: row.started_at?.toISOString() ?? null,
    completedAt: row.completed_at?.toISOString() ?? null,
  };
}

function assertBlockRevision(row: BlockExecRow, expected: number) {
  if (Number(row.revision) !== expected)
    throw new AppError('REVISION_CONFLICT', '상태가 바뀌었습니다. 화면을 다시 불러와 주세요.', {
      details: { currentRevision: Number(row.revision), status: row.status },
    });
}

// ---------------------------------------------------------------------------
// 명령 공통
// ---------------------------------------------------------------------------

function assertRevision(row: UnitRow, expected: number) {
  if (Number(row.revision) !== expected) {
    throw new AppError('REVISION_CONFLICT', '상태가 바뀌었습니다. 화면을 다시 불러와 주세요.', {
      details: { currentRevision: Number(row.revision), status: row.status },
    });
  }
}

function policyOf(row: UnitRow) {
  return {
    progression: row.progression_policy,
    wrong: row.wrong_policy,
    teacherCheck: row.teacher_check_rule,
  };
}

function toAppError(e: unknown): never {
  if (e instanceof InvalidTransition) throw new AppError('INVALID_TRANSITION', e.message);
  throw e;
}

/** 상태 갱신 + 블록 완료 판정. 돌려주는 값은 블록이 이번에 완료됐는지. */
async function applyStatus(
  c: PoolClient,
  row: UnitRow,
  next: { status: UnitExecutionStatus; teacherResult?: TeacherResult },
): Promise<boolean> {
  await c.query(
    `UPDATE unit_executions
        SET status = $2,
            teacher_result = COALESCE($3, teacher_result),
            started_at = COALESCE(started_at, CASE WHEN $2 <> 'READY' THEN now() END),
            completed_at = CASE WHEN $2 = 'COMPLETED' THEN COALESCE(completed_at, now()) ELSE NULL END,
            revision = revision + 1
      WHERE id = $1`,
    [row.id, next.status, next.teacherResult ?? null],
  );
  if (row.block_execution_status === 'NOT_STARTED') {
    await c.query(
      `UPDATE block_executions SET status = 'ACTIVE', started_at = COALESCE(started_at, now()), revision = revision + 1 WHERE id = $1 AND status = 'NOT_STARTED'`,
      [row.block_execution_id],
    );
  }
  if (next.status !== 'COMPLETED') return false;
  const remaining = await c.query(
    `SELECT 1 FROM unit_executions WHERE block_execution_id = $1 AND status <> 'COMPLETED' LIMIT 1`,
    [row.block_execution_id],
  );
  if (remaining.rowCount) return false;
  await c.query(
    `UPDATE block_executions SET status = 'COMPLETED', completed_at = COALESCE(completed_at, now()), revision = revision + 1 WHERE id = $1`,
    [row.block_execution_id],
  );
  return true;
}

async function newAttemptIfNeeded(
  c: PoolClient,
  academyId: string,
  row: UnitRow,
  copy: boolean,
): Promise<void> {
  const cur = await c.query<{ attempt_no: number; ink_document_id: string | null }>(
    `SELECT attempt_no, ink_document_id FROM attempts WHERE id = $1`,
    [row.current_attempt_id],
  );
  const prev = cur.rows[0];
  await createAttempt(c, {
    academyId,
    unitExecutionId: row.id,
    studentId: row.student_id,
    attemptNo: (prev?.attempt_no ?? 0) + 1,
    logicalWidth: row.logical_width,
    logicalHeight: row.logical_height,
    backgroundAssetId: row.background_asset_id,
    copyFromDocumentId: copy ? (prev?.ink_document_id ?? null) : null,
  });
}

function scopeOf(p: Exclude<Principal, { kind: 'DEVICE' }>) {
  return p.kind === 'MEMBER'
    ? { academyId: p.academyId, actorKind: 'MEMBER' as const, actorId: p.membershipId }
    : { academyId: p.academyId, actorKind: 'STUDENT' as const, actorId: p.studentId };
}

// ---------------------------------------------------------------------------
// 라우트
// ---------------------------------------------------------------------------

export async function learnRoutes(app: FastifyInstance): Promise<void> {
  /**
   * 학생의 현재 활동. 규칙: 종료되지 않은 가장 최근 수업에서, 계획 순서상 첫 미완료 블록의 첫 미완료 단위.
   * 자신의 시도·필기 문서 포인터를 포함하고, 정답 ID·원본 PDF·다른 학생 정보는 포함하지 않는다.
   */
  app.get('/api/v1/me/current-activity', async (req) => {
    const p = requireStudent(req);
    return withTenantTx(app.pool, tenantOf(p), (c) =>
      loadCurrentActivity(c, p.academyId, p.studentId),
    );
  });

  /** 학생이 자신의 단위 수행 하나를 다시 읽는다 (명령 후 갱신용). 타 학생 것은 404. */
  app.get('/api/v1/units/:executionId', async (req) => {
    const principal = req.principal;
    if (!principal || principal.kind === 'DEVICE') throw errors.unauthenticated();
    const { executionId } = execParam.parse(req.params);
    return withTenantTx(app.pool, tenantOf(principal), async (c) => {
      const row = await loadUnit(c, executionId);
      if (!row || (principal.kind === 'STUDENT' && row.student_id !== principal.studentId))
        throw errors.notFound('문제를 찾을 수 없습니다.');
      return { unit: await unitDto(c, principal.academyId, row) };
    });
  });

  /**
   * ‘다 풀었어요’ (02 §4): 서버 필기 워터마크(ink latest_seq)가 클라이언트가 ACK 받은 값과 같아야 한다.
   * 다르면 미전송 획이 있거나 다른 기기에서 쓴 것이므로 409로 돌려보낸다.
   */
  app.post('/api/v1/units/:executionId/complete', async (req, reply) => {
    const p = requireStudent(req);
    const { executionId } = execParam.parse(req.params);
    const body = CompleteUnitRequest.parse(req.body);
    const key = idempotencyKeyOf(req);
    let notify: { sessionId: string; studentId: string } | null = null;
    const result = await withTenantTx(app.pool, tenantOf(p), (c) =>
      runIdempotent(c, scopeOf(p), key, 'unit.complete', { executionId, ...body }, async () => {
        const row = await loadUnit(c, executionId, true);
        if (!row || row.student_id !== p.studentId)
          throw errors.notFound('문제를 찾을 수 없습니다.');
        assertRevision(row, body.expectedRevision);
        const refs = await ensureCurrentAttempt(c, {
          academyId: p.academyId,
          unitExecutionId: row.id,
          studentId: p.studentId,
          logicalWidth: row.logical_width,
          logicalHeight: row.logical_height,
          backgroundAssetId: row.background_asset_id,
        });
        const d = await c.query<{ latest_seq: string }>(
          `SELECT latest_seq FROM ink_documents WHERE id = $1`,
          [refs.inkDocumentId],
        );
        const serverSeq = Number(d.rows[0]!.latest_seq);
        if (serverSeq !== body.inkLatestSeq) {
          throw new AppError(
            'REVISION_CONFLICT',
            serverSeq > body.inkLatestSeq
              ? '다른 기기에서 쓴 필기가 있습니다. 화면을 다시 불러온 뒤 눌러 주세요.'
              : '필기가 아직 모두 저장되지 않았습니다. 저장이 끝나면 다시 눌러 주세요.',
            {
              details: { serverSeq, clientSeq: body.inkLatestSeq },
              retryable: serverSeq < body.inkLatestSeq,
            },
          );
        }
        let next;
        try {
          next = nextUnitStatus(row.status, policyOf(row), { type: 'COMPLETE_REQUEST' });
        } catch (e) {
          toAppError(e);
        }
        if (row.status !== 'SELF_CHECK') {
          await applyStatus(c, row, next!);
          await c.query(
            `UPDATE attempts SET completion_requested_at = COALESCE(completion_requested_at, now()) WHERE id = $1`,
            [refs.attemptId],
          );
          await learningEvent(c, {
            academyId: p.academyId,
            sessionId: row.session_id,
            studentId: p.studentId,
            actorKind: 'STUDENT',
            actorId: p.studentId,
            type: 'unit.complete_requested',
            payload: { unitExecutionId: row.id, attemptNo: refs.attemptNo, inkSeq: serverSeq },
          });
        }
        const fresh = (await loadUnit(c, executionId))!;
        const body2: UnitCommandResponse = {
          unit: await unitDto(c, p.academyId, fresh),
          blockCompleted: false,
        };
        notify = { sessionId: row.session_id, studentId: row.student_id };
        return { status: 200, body: body2 };
      }),
    );
    if (notify)
      app.realtime.notifyActivity({
        ...(notify as { sessionId: string; studentId: string }),
        reason: 'unit',
      });
    return reply.status(result.status).send(result.body);
  });

  /** 자가채점 (GRADE-02: self_result는 강사 판정과 다른 필드). 틀리면 정책에 따라 새 시도 또는 강사 확인 대기. */
  app.post('/api/v1/units/:executionId/self-check', async (req, reply) => {
    const p = requireStudent(req);
    const { executionId } = execParam.parse(req.params);
    const body = SelfCheckRequest.parse(req.body);
    const key = idempotencyKeyOf(req);
    let notify: { sessionId: string; studentId: string } | null = null;
    let helpNotify: { helpRequestId: string } | null = null;
    let fallbackChanged = false;
    const result = await withTenantTx(app.pool, tenantOf(p), (c) =>
      runIdempotent(c, scopeOf(p), key, 'unit.selfCheck', { executionId, ...body }, async () => {
        const row = await loadUnit(c, executionId, true);
        if (!row || row.student_id !== p.studentId)
          throw errors.notFound('문제를 찾을 수 없습니다.');
        assertRevision(row, body.expectedRevision);
        let next;
        try {
          next = nextUnitStatus(row.status, policyOf(row), {
            type: 'SELF_CHECK',
            result: body.result,
          });
        } catch (e) {
          toAppError(e);
        }
        await c.query(
          `UPDATE attempts SET self_result = $2, self_checked_at = now() WHERE id = $1`,
          [row.current_attempt_id, body.result],
        );
        const blockCompleted = await applyStatus(c, row, next!);
        if (next!.newAttempt)
          await newAttemptIfNeeded(c, p.academyId, row, body.revise === 'CONTINUE');
        if (await afterUnitChange(c, p.academyId, row, next!.status, blockCompleted))
          fallbackChanged = true;
        await learningEvent(c, {
          academyId: p.academyId,
          sessionId: row.session_id,
          studentId: p.studentId,
          actorKind: 'STUDENT',
          actorId: p.studentId,
          type: 'unit.self_checked',
          payload: { unitExecutionId: row.id, result: body.result, next: next!.status },
        });
        // 강사 확인 대기로 들어가면 확인 요청(REVIEW)을 자동으로 올린다 (02 §6 requestKind, 02 §8 대기 측정)
        if (next!.status === 'AWAITING_REVIEW') {
          const ctx = await currentContext(c, p.academyId, p.studentId);
          if (ctx && ctx.unitExecutionId === row.id) {
            const r = await createOrGetRequest(c, p.academyId, ctx, 'SYSTEM', 'REVIEW');
            if (r.created) helpNotify = { helpRequestId: r.row.id };
            // 확인을 기다리는 동안 독립 진행이 막히면 설정에 따라 대체학습 자동 배정 (02 §7 트리거)
            const fb = await maybeAutoFallback(c, {
              academyId: p.academyId,
              sessionId: row.session_id,
              sessionStudentId: row.session_student_id,
              studentId: p.studentId,
              origin: await originPointer(c, p.academyId, p.studentId),
            });
            if (fb) fallbackChanged = true;
          }
        }
        const fresh = (await loadUnit(c, executionId))!;
        const out: UnitCommandResponse = {
          unit: await unitDto(c, p.academyId, fresh),
          blockCompleted,
        };
        notify = { sessionId: row.session_id, studentId: row.student_id };
        return { status: 200, body: out };
      }),
    );
    if (notify)
      app.realtime.notifyActivity({
        ...(notify as { sessionId: string; studentId: string }),
        reason: 'unit',
      });
    if (notify && helpNotify)
      app.realtime.notifyHelp({
        ...(notify as { sessionId: string; studentId: string }),
        helpRequestId: (helpNotify as { helpRequestId: string }).helpRequestId,
        reason: 'request',
      });
    if (notify && fallbackChanged)
      app.realtime.notifyActivity({
        ...(notify as { sessionId: string; studentId: string }),
        reason: 'fallback',
      });
    return reply.status(result.status).send(result.body);
  });

  /** 강사 판정 (학생은 호출 불가). teacher_result는 자가채점과 별도 필드에 남는다. */
  app.post('/api/v1/units/:executionId/review', async (req, reply) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { executionId } = execParam.parse(req.params);
    const body = TeacherReviewRequest.parse(req.body);
    const key = idempotencyKeyOf(req);
    let notify: { sessionId: string; studentId: string } | null = null;
    let helpResolved = false;
    let fallbackChanged = false;
    const result = await withTenantTx(app.pool, tenantOf(p), (c) =>
      runIdempotent(c, scopeOf(p), key, 'unit.review', { executionId, ...body }, async () => {
        const row = await loadUnit(c, executionId, true);
        if (!row) throw errors.notFound('수행을 찾을 수 없습니다.');
        assertRevision(row, body.expectedRevision);
        let next;
        try {
          next = nextUnitStatus(row.status, policyOf(row), {
            type: 'TEACHER_REVIEW',
            result: body.result,
          });
        } catch (e) {
          toAppError(e);
        }
        await c.query(`UPDATE attempts SET teacher_result = $2 WHERE id = $1`, [
          row.current_attempt_id,
          body.result,
        ]);
        const resolved = await resolveRequestsForUnit(
          c,
          p.academyId,
          row.id,
          p.membershipId,
          `판정 ${body.result}`,
        );
        if (resolved.length) helpResolved = true;
        const blockCompleted = await applyStatus(c, row, next!);
        if (next!.newAttempt) await newAttemptIfNeeded(c, p.academyId, row, true);
        if (await afterUnitChange(c, p.academyId, row, next!.status, blockCompleted))
          fallbackChanged = true;
        await audit(c, {
          academyId: p.academyId,
          actorKind: 'MEMBER',
          actorId: p.membershipId,
          action: 'unit.review',
          targetType: 'unit_execution',
          targetId: row.id,
          payload: { result: body.result, next: next!.status },
        });
        await learningEvent(c, {
          academyId: p.academyId,
          sessionId: row.session_id,
          studentId: row.student_id,
          actorKind: 'MEMBER',
          actorId: p.membershipId,
          type: 'unit.reviewed',
          payload: { unitExecutionId: row.id, result: body.result, next: next!.status },
        });
        const fresh = (await loadUnit(c, executionId))!;
        const out: UnitCommandResponse = {
          unit: await unitDto(c, p.academyId, fresh),
          blockCompleted,
        };
        notify = { sessionId: row.session_id, studentId: row.student_id };
        return { status: 200, body: out };
      }),
    );
    if (notify)
      app.realtime.notifyActivity({
        ...(notify as { sessionId: string; studentId: string }),
        reason: 'unit',
      });
    if (notify && helpResolved)
      app.realtime.notifyHelp({
        ...(notify as { sessionId: string; studentId: string }),
        helpRequestId: null,
        reason: 'resolve',
      });
    if (notify && fallbackChanged)
      app.realtime.notifyActivity({
        ...(notify as { sessionId: string; studentId: string }),
        reason: 'fallback',
      });
    return reply.status(result.status).send(result.body);
  });

  /**
   * GRADE-01: 채점 가능 상태(SELF_CHECK 이후)에서만 해당 단위의 정답을 돌려준다.
   * 학생은 자신의 수행만(AUTH-02, 타인 것은 NOT_FOUND). 교사는 학원 내 어떤 수행이든 열람 가능.
   */
  app.get('/api/v1/units/:executionId/answer', async (req) => {
    const principal = req.principal;
    if (!principal || principal.kind === 'DEVICE') throw errors.unauthenticated();
    const { executionId } = execParam.parse(req.params);
    return withTenantTx(app.pool, tenantOf(principal), async (c): Promise<UnitAnswerResponse> => {
      const row = await loadUnit(c, executionId);
      if (!row || (principal.kind === 'STUDENT' && row.student_id !== principal.studentId)) {
        throw errors.notFound('문제를 찾을 수 없습니다.');
      }
      if (principal.kind === 'STUDENT' && !isAnswerVisible(row.status)) {
        throw new AppError('ANSWER_NOT_AVAILABLE', '풀이를 마친 뒤에 정답을 볼 수 있습니다.');
      }
      if (row.ak_status !== 'FIXED' || row.answer_version === null || !row.answer_doc_id) {
        throw new AppError('ANSWER_NOT_AVAILABLE', '이 문제의 정답은 강사가 직접 확인합니다.');
      }
      const answerVersion = Number(row.answer_version);
      const ops = await loadOps(c, row.answer_doc_id, { uptoSeq: answerVersion });
      let revealedAt = new Date();
      if (principal.kind === 'STUDENT' && row.current_attempt_id) {
        const a = await c.query<{ answer_revealed_at: Date }>(
          `UPDATE attempts SET answer_revealed_at = COALESCE(answer_revealed_at, now()) WHERE id = $1 RETURNING answer_revealed_at`,
          [row.current_attempt_id],
        );
        revealedAt = a.rows[0]?.answer_revealed_at ?? revealedAt;
      }
      return {
        unitExecutionId: executionId,
        answerVersion,
        answerMode: row.answer_mode,
        logicalWidth: row.logical_width,
        logicalHeight: row.logical_height,
        operations: ops,
        revealedAt: revealedAt.toISOString(),
      };
    });
  });

  /**
   * 강사: 개념 설명 지도 시작 (02 §3). NOT_STARTED → ACTIVE. 학생 클릭으로는 시작·완료되지 않는다.
   */
  app.post('/api/v1/block-executions/:id/start', async (req, reply) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = blockParam.parse(req.params);
    const body = BlockTeacherCommandRequest.parse(req.body);
    const key = idempotencyKeyOf(req);
    let notify: { sessionId: string; studentId: string } | null = null;
    const result = await withTenantTx(app.pool, tenantOf(p), (c) =>
      runIdempotent(c, scopeOf(p), key, 'block.start', { id, ...body }, async () => {
        const row = await loadBlockExec(c, id, true);
        if (!row) throw errors.notFound('수행을 찾을 수 없습니다.');
        assertBlockRevision(row, body.expectedRevision);
        if (row.status === 'COMPLETED')
          throw new AppError('INVALID_TRANSITION', '이미 끝난 블록입니다.');
        if (Number(row.unit_count) > 0)
          throw new AppError('INVALID_TRANSITION', '문제 블록은 학생의 풀이로 시작됩니다.');
        if (row.status === 'NOT_STARTED') {
          await c.query(
            `UPDATE block_executions SET status = 'ACTIVE', started_at = COALESCE(started_at, now()), revision = revision + 1 WHERE id = $1`,
            [id],
          );
          await learningEvent(c, {
            academyId: p.academyId,
            sessionId: row.session_id,
            studentId: row.student_id,
            actorKind: 'MEMBER',
            actorId: p.membershipId,
            type: row.kind === 'CONCEPT' ? 'concept.started' : 'block.started_by_teacher',
            payload: { blockExecutionId: id },
          });
        }
        notify = { sessionId: row.session_id, studentId: row.student_id };
        return { status: 200, body: blockResponse((await loadBlockExec(c, id))!) };
      }),
    );
    if (notify)
      app.realtime.notifyActivity({
        ...(notify as { sessionId: string; studentId: string }),
        reason: 'block',
      });
    return reply.status(result.status).send(result.body);
  });

  /**
   * 강사: 단위 없는 블록 완료 처리 (개념 설명 종료, 동영상 강사 완료). 문제 블록은 단위 판정으로만 끝난다.
   */
  app.post('/api/v1/block-executions/:id/complete', async (req, reply) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = blockParam.parse(req.params);
    const body = BlockTeacherCommandRequest.parse(req.body);
    const key = idempotencyKeyOf(req);
    let notify: { sessionId: string; studentId: string } | null = null;
    const result = await withTenantTx(app.pool, tenantOf(p), (c) =>
      runIdempotent(c, scopeOf(p), key, 'block.complete', { id, ...body }, async () => {
        const row = await loadBlockExec(c, id, true);
        if (!row) throw errors.notFound('수행을 찾을 수 없습니다.');
        assertBlockRevision(row, body.expectedRevision);
        if (Number(row.unit_count) > 0)
          throw new AppError('INVALID_TRANSITION', '문제 블록은 각 문항의 판정으로 끝납니다.');
        if (row.status !== 'COMPLETED') {
          await c.query(
            `UPDATE block_executions SET status = 'COMPLETED', started_at = COALESCE(started_at, now()),
                    completed_at = COALESCE(completed_at, now()), revision = revision + 1 WHERE id = $1`,
            [id],
          );
          await audit(c, {
            academyId: p.academyId,
            actorKind: 'MEMBER',
            actorId: p.membershipId,
            action: 'block.complete',
            targetType: 'block_execution',
            targetId: id,
            payload: { kind: row.kind, from: row.status },
          });
          await learningEvent(c, {
            academyId: p.academyId,
            sessionId: row.session_id,
            studentId: row.student_id,
            actorKind: 'MEMBER',
            actorId: p.membershipId,
            type: row.kind === 'CONCEPT' ? 'concept.ended' : 'block.completed_by_teacher',
            payload: { blockExecutionId: id },
          });
        }
        notify = { sessionId: row.session_id, studentId: row.student_id };
        return { status: 200, body: blockResponse((await loadBlockExec(c, id))!) };
      }),
    );
    if (notify)
      app.realtime.notifyActivity({
        ...(notify as { sessionId: string; studentId: string }),
        reason: 'block',
      });
    return reply.status(result.status).send(result.body);
  });

  /** 학생: 동영상 재생 위치 저장. 첫 저장에서 ACTIVE. 재생 실패는 기록만 하고 완료로 바꾸지 않는다. */
  app.post('/api/v1/block-executions/:id/video/progress', async (req) => {
    const p = requireStudent(req);
    const { id } = blockParam.parse(req.params);
    const body = VideoProgressRequest.parse(req.body);
    return withTenantTx(app.pool, tenantOf(p), async (c) => {
      const row = await loadBlockExec(c, id, true);
      if (!row || row.student_id !== p.studentId) throw errors.notFound('활동을 찾을 수 없습니다.');
      if (row.kind !== 'VIDEO') throw new AppError('INVALID_TRANSITION', '동영상 블록이 아닙니다.');
      if (row.status === 'COMPLETED') return blockResponse(row);
      const progress = {
        ...row.progress,
        positionSec: body.positionSec,
        savedAt: new Date().toISOString(),
        ...(body.playbackFailed !== undefined ? { playbackFailed: body.playbackFailed } : {}),
      };
      await c.query(
        `UPDATE block_executions SET progress = $2, status = 'ACTIVE', started_at = COALESCE(started_at, now()),
                revision = revision + CASE WHEN status = 'NOT_STARTED' THEN 1 ELSE 0 END WHERE id = $1`,
        [id, JSON.stringify(progress)],
      );
      if (body.playbackFailed) {
        await learningEvent(c, {
          academyId: p.academyId,
          sessionId: row.session_id,
          studentId: p.studentId,
          actorKind: 'STUDENT',
          actorId: p.studentId,
          type: 'video.playback_failed',
          payload: { blockExecutionId: id, positionSec: body.positionSec },
        });
      }
      const out = blockResponse((await loadBlockExec(c, id))!);
      if (row.status === 'NOT_STARTED')
        app.realtime.notifyActivity({
          sessionId: row.session_id,
          studentId: p.studentId,
          reason: 'video',
        });
      return out;
    });
  });

  /** 학생: 동영상 다 봤어요 (02 §3 '지정 끝 또는 학생 완료'). 재생 완료와 이해도는 다르므로 자가채점은 없다. */
  app.post('/api/v1/block-executions/:id/video/complete', async (req, reply) => {
    const p = requireStudent(req);
    const { id } = blockParam.parse(req.params);
    const body = VideoCompleteRequest.parse(req.body);
    const key = idempotencyKeyOf(req);
    let notify: { sessionId: string; studentId: string } | null = null;
    const result = await withTenantTx(app.pool, tenantOf(p), (c) =>
      runIdempotent(c, scopeOf(p), key, 'video.complete', { id, ...body }, async () => {
        const row = await loadBlockExec(c, id, true);
        if (!row || row.student_id !== p.studentId)
          throw errors.notFound('활동을 찾을 수 없습니다.');
        if (row.kind !== 'VIDEO')
          throw new AppError('INVALID_TRANSITION', '이 활동은 선생님이 끝내 주셔야 합니다.');
        assertBlockRevision(row, body.expectedRevision);
        if (row.status !== 'COMPLETED') {
          const progress = {
            ...row.progress,
            positionSec: body.positionSec,
            savedAt: new Date().toISOString(),
          };
          await c.query(
            `UPDATE block_executions SET status = 'COMPLETED', progress = $2, started_at = COALESCE(started_at, now()),
                    completed_at = COALESCE(completed_at, now()), revision = revision + 1 WHERE id = $1`,
            [id, JSON.stringify(progress)],
          );
          await learningEvent(c, {
            academyId: p.academyId,
            sessionId: row.session_id,
            studentId: p.studentId,
            actorKind: 'STUDENT',
            actorId: p.studentId,
            type: 'video.completed',
            payload: { blockExecutionId: id, positionSec: body.positionSec },
          });
        }
        notify = { sessionId: row.session_id, studentId: row.student_id };
        return { status: 200, body: blockResponse((await loadBlockExec(c, id))!) };
      }),
    );
    if (notify)
      app.realtime.notifyActivity({
        ...(notify as { sessionId: string; studentId: string }),
        reason: 'block',
      });
    return reply.status(result.status).send(result.body);
  });

  /**
   * 강사: 블록 이월 (02 §5 '강사의 명시적 이월', §1 DEFERRED). 어떤 종류든 아직 끝나지 않은 블록을 다음 시간으로 넘긴다.
   * 미완료 단위를 완료로 바꾸지 않으며, 학생의 현재 활동은 다음 블록으로 넘어간다.
   */
  app.post('/api/v1/block-executions/:id/defer', async (req, reply) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = blockParam.parse(req.params);
    const body = BlockTeacherCommandRequest.parse(req.body);
    const key = idempotencyKeyOf(req);
    let notify: { sessionId: string; studentId: string } | null = null;
    const result = await withTenantTx(app.pool, tenantOf(p), (c) =>
      runIdempotent(c, scopeOf(p), key, 'block.defer', { id, ...body }, async () => {
        const row = await loadBlockExec(c, id, true);
        if (!row) throw errors.notFound('수행을 찾을 수 없습니다.');
        assertBlockRevision(row, body.expectedRevision);
        if (row.status === 'COMPLETED')
          throw new AppError('INVALID_TRANSITION', '이미 끝난 블록은 이월할 수 없습니다.');
        if (row.status !== 'DEFERRED') {
          await c.query(
            `UPDATE block_executions SET status = 'DEFERRED', revision = revision + 1 WHERE id = $1`,
            [id],
          );
          await c.query(
            `UPDATE unit_executions SET teacher_result = 'DEFERRED', revision = revision + 1
              WHERE block_execution_id = $1 AND status <> 'COMPLETED'`,
            [id],
          );
          await audit(c, {
            academyId: p.academyId,
            actorKind: 'MEMBER',
            actorId: p.membershipId,
            action: 'block.defer',
            targetType: 'block_execution',
            targetId: id,
            payload: { kind: row.kind, from: row.status },
          });
          await learningEvent(c, {
            academyId: p.academyId,
            sessionId: row.session_id,
            studentId: row.student_id,
            actorKind: 'MEMBER',
            actorId: p.membershipId,
            type: 'block.deferred',
            payload: { blockExecutionId: id },
          });
        }
        notify = { sessionId: row.session_id, studentId: row.student_id };
        return { status: 200, body: blockResponse((await loadBlockExec(c, id))!) };
      }),
    );
    if (notify)
      app.realtime.notifyActivity({
        ...(notify as { sessionId: string; studentId: string }),
        reason: 'block',
      });
    return reply.status(result.status).send(result.body);
  });
}
