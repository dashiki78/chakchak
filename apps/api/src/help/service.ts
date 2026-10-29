import type { PoolClient } from 'pg';
import type {
  BlockKind,
  HelpContextDto,
  HelpRequestDto,
  HelpRequestKind,
  HelpRequestStatus,
  InterventionDto,
  InterventionResult,
} from '@chakchak/contracts';
import { AppError, errors } from '../errors.js';
import { learningEvent } from '../lib/events.js';

export const ACTIVE_STATUSES: HelpRequestStatus[] = ['OPEN', 'ACKNOWLEDGED', 'IN_SERVICE'];

const UNIT_STATE_LABEL: Record<string, string> = {
  READY: '시작 전',
  SOLVING: '풀이 중',
  SELF_CHECK: '자가채점 중',
  REVISING: '오답 수정 중',
  AWAITING_REVIEW: '확인 대기',
  COMPLETED: '완료',
};

interface RequestRow {
  id: string;
  session_id: string;
  student_id: string;
  student_name: string;
  block_execution_id: string;
  unit_execution_id: string | null;
  attempt_id: string | null;
  request_kind: HelpRequestKind;
  label: string;
  context_snapshot: HelpContextDto;
  status: HelpRequestStatus;
  revision: string;
  requested_at: Date;
  acknowledged_at: Date | null;
  promised_at: Date | null;
  service_started_at: Date | null;
  resolved_at: Date | null;
  canceled_at: Date | null;
  resolution: string | null;
  serving_teacher_name: string | null;
}

const REQUEST_SQL = `
  SELECT hr.id, hr.session_id, hr.student_id, s.display_name AS student_name, hr.block_execution_id, hr.unit_execution_id,
         hr.attempt_id, hr.request_kind, hr.label, hr.context_snapshot, hr.status, hr.revision, hr.requested_at,
         hr.acknowledged_at, hr.promised_at, hr.service_started_at, hr.resolved_at, hr.canceled_at, hr.resolution,
         (SELECT u.display_name FROM teaching_interventions ti JOIN memberships m ON m.id = ti.teacher_membership_id
            JOIN users u ON u.id = m.user_id WHERE ti.help_request_id = hr.id AND ti.ended_at IS NULL LIMIT 1) AS serving_teacher_name
    FROM help_requests hr JOIN students s ON s.id = hr.student_id`;

export function requestDto(r: RequestRow, now = Date.now()): HelpRequestDto {
  const waitEnd = r.service_started_at ?? r.canceled_at ?? r.resolved_at;
  const waitingSeconds = Math.max(
    0,
    Math.round(((waitEnd ? waitEnd.getTime() : now) - r.requested_at.getTime()) / 1000),
  );
  const overdue =
    r.promised_at && !r.service_started_at && ACTIVE_STATUSES.includes(r.status)
      ? Math.max(0, Math.round((now - r.promised_at.getTime()) / 1000))
      : null;
  return {
    id: r.id,
    sessionId: r.session_id,
    studentId: r.student_id,
    studentName: r.student_name,
    blockExecutionId: r.block_execution_id,
    unitExecutionId: r.unit_execution_id,
    attemptId: r.attempt_id,
    kind: r.request_kind,
    label: r.label,
    context: r.context_snapshot,
    status: r.status,
    revision: Number(r.revision),
    requestedAt: r.requested_at.toISOString(),
    acknowledgedAt: r.acknowledged_at?.toISOString() ?? null,
    promisedAt: r.promised_at?.toISOString() ?? null,
    serviceStartedAt: r.service_started_at?.toISOString() ?? null,
    resolvedAt: r.resolved_at?.toISOString() ?? null,
    canceledAt: r.canceled_at?.toISOString() ?? null,
    resolution: r.resolution,
    waitingSeconds,
    overdueSeconds: overdue !== null && overdue > 0 ? overdue : null,
    servingTeacherName: r.serving_teacher_name,
  };
}

export async function loadRequest(
  c: PoolClient,
  id: string,
  lock = false,
): Promise<RequestRow | null> {
  const r = await c.query<RequestRow>(
    `${REQUEST_SQL} WHERE hr.id = $1${lock ? ' FOR UPDATE OF hr' : ''}`,
    [id],
  );
  return r.rows[0] ?? null;
}

export async function listRequests(
  c: PoolClient,
  where: { sessionId?: string; studentId?: string; activeOnly: boolean },
): Promise<HelpRequestDto[]> {
  const r = await c.query<RequestRow>(
    `${REQUEST_SQL}
      WHERE ($1::uuid IS NULL OR hr.session_id = $1)
        AND ($2::uuid IS NULL OR hr.student_id = $2)
        AND (NOT $3 OR hr.status IN ('OPEN', 'ACKNOWLEDGED', 'IN_SERVICE'))
      ORDER BY hr.requested_at`,
    [where.sessionId ?? null, where.studentId ?? null, where.activeOnly],
  );
  const now = Date.now();
  return r.rows.map((x) => requestDto(x, now));
}

/** 현재 활동 맥락. 학생의 현재 블록(필요하면 단위)에서 요청을 만든다. */
export interface ActivityContext {
  sessionId: string;
  studentId: string;
  blockExecutionId: string;
  blockKind: BlockKind;
  blockTitle: string;
  blockPosition: { index: number; total: number } | null;
  unitExecutionId: string | null;
  unitLabel: string | null;
  unitStatus: string | null;
  attemptId: string | null;
  attemptNo: number | null;
  selfResult: string | null;
  unitPosition: { index: number; total: number } | null;
}

export function buildLabel(ctx: ActivityContext): string {
  const state =
    ctx.unitStatus !== null
      ? (UNIT_STATE_LABEL[ctx.unitStatus] ?? ctx.unitStatus)
      : ctx.blockKind === 'CONCEPT'
        ? '설명 대기'
        : ctx.blockKind === 'VIDEO'
          ? '영상 시청 중'
          : '진행 중';
  const parts = [ctx.blockTitle];
  if (ctx.unitLabel) parts.push(ctx.unitLabel);
  parts.push(state);
  return parts.join(' · ');
}

/**
 * 요청 생성 (HELP-01). 같은 학생·단위의 활성 요청이 있으면 그것을 돌려준다(중복 클릭·재전송).
 * kind는 맥락에서: 확인 대기면 REVIEW, 아니면 HELP.
 */
export async function createOrGetRequest(
  c: PoolClient,
  academyId: string,
  ctx: ActivityContext,
  by: 'STUDENT' | 'MEMBER' | 'SYSTEM',
  kindOverride?: HelpRequestKind,
): Promise<{ row: RequestRow; created: boolean }> {
  const existing = await c.query<{ id: string }>(
    `SELECT id FROM help_requests
      WHERE student_id = $1 AND status IN ('OPEN', 'ACKNOWLEDGED', 'IN_SERVICE')
        AND (($2::uuid IS NOT NULL AND unit_execution_id = $2) OR ($2::uuid IS NULL AND unit_execution_id IS NULL AND block_execution_id = $3))
      LIMIT 1`,
    [ctx.studentId, ctx.unitExecutionId, ctx.blockExecutionId],
  );
  if (existing.rows[0])
    return { row: (await loadRequest(c, existing.rows[0].id))!, created: false };
  const kind: HelpRequestKind =
    kindOverride ?? (ctx.unitStatus === 'AWAITING_REVIEW' ? 'REVIEW' : 'HELP');
  const snapshot: HelpContextDto = {
    blockKind: ctx.blockKind,
    blockTitle: ctx.blockTitle,
    unitLabel: ctx.unitLabel,
    unitStatus: ctx.unitStatus,
    attemptNo: ctx.attemptNo,
    selfResult: ctx.selfResult,
    unitPosition: ctx.unitPosition,
    blockPosition: ctx.blockPosition,
  };
  const ins = await c.query<{ id: string }>(
    `INSERT INTO help_requests (academy_id, session_id, student_id, block_execution_id, unit_execution_id, attempt_id, request_kind, label, context_snapshot, created_by_actor_kind)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
    [
      academyId,
      ctx.sessionId,
      ctx.studentId,
      ctx.blockExecutionId,
      ctx.unitExecutionId,
      ctx.attemptId,
      kind,
      buildLabel(ctx),
      JSON.stringify(snapshot),
      by,
    ],
  );
  await learningEvent(c, {
    academyId,
    sessionId: ctx.sessionId,
    studentId: ctx.studentId,
    actorKind: by,
    actorId: by === 'STUDENT' ? ctx.studentId : null,
    type: kind === 'REVIEW' ? 'help.review_requested' : 'help.requested',
    payload: { helpRequestId: ins.rows[0]!.id, unitExecutionId: ctx.unitExecutionId },
  });
  return { row: (await loadRequest(c, ins.rows[0]!.id))!, created: true };
}

/** 단위의 활성 요청을 모두 해결 처리 (강사 판정 뒤). 돌려주는 값은 해결된 요청. */
export async function resolveRequestsForUnit(
  c: PoolClient,
  academyId: string,
  unitExecutionId: string,
  by: string,
  resolution: string,
): Promise<RequestRow[]> {
  const r = await c.query<{ id: string }>(
    `UPDATE help_requests SET status = 'RESOLVED', resolved_at = now(), resolved_by_membership_id = $2, resolution = $3, revision = revision + 1
      WHERE unit_execution_id = $1 AND status IN ('OPEN', 'ACKNOWLEDGED', 'IN_SERVICE') RETURNING id`,
    [unitExecutionId, by, resolution],
  );
  const out: RequestRow[] = [];
  for (const x of r.rows) {
    await c.query(
      `UPDATE teaching_interventions SET ended_at = now(), result = 'RESOLVED' WHERE help_request_id = $1 AND ended_at IS NULL`,
      [x.id],
    );
    const row = (await loadRequest(c, x.id))!;
    out.push(row);
    await learningEvent(c, {
      academyId,
      sessionId: row.session_id,
      studentId: row.student_id,
      actorKind: 'MEMBER',
      actorId: by,
      type: 'help.resolved',
      payload: { helpRequestId: x.id, resolution },
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 지도 구간
// ---------------------------------------------------------------------------

interface InterventionRow {
  id: string;
  session_id: string;
  student_id: string;
  student_name: string;
  teacher_membership_id: string;
  teacher_name: string;
  help_request_id: string | null;
  started_at: Date;
  ended_at: Date | null;
  result: InterventionResult | null;
  note: string | null;
}

const INTERVENTION_SQL = `
  SELECT ti.id, ti.session_id, ti.student_id, s.display_name AS student_name, ti.teacher_membership_id,
         u.display_name AS teacher_name, ti.help_request_id, ti.started_at, ti.ended_at, ti.result, ti.note
    FROM teaching_interventions ti
    JOIN students s ON s.id = ti.student_id
    JOIN memberships m ON m.id = ti.teacher_membership_id
    JOIN users u ON u.id = m.user_id`;

export function interventionDto(r: InterventionRow, now = Date.now()): InterventionDto {
  return {
    id: r.id,
    sessionId: r.session_id,
    studentId: r.student_id,
    studentName: r.student_name,
    teacherMembershipId: r.teacher_membership_id,
    teacherName: r.teacher_name,
    helpRequestId: r.help_request_id,
    startedAt: r.started_at.toISOString(),
    endedAt: r.ended_at?.toISOString() ?? null,
    result: r.result,
    note: r.note,
    durationSeconds: Math.max(
      0,
      Math.round(((r.ended_at ? r.ended_at.getTime() : now) - r.started_at.getTime()) / 1000),
    ),
  };
}

export async function loadIntervention(
  c: PoolClient,
  id: string,
  lock = false,
): Promise<InterventionRow | null> {
  const r = await c.query<InterventionRow>(
    `${INTERVENTION_SQL} WHERE ti.id = $1${lock ? ' FOR UPDATE OF ti' : ''}`,
    [id],
  );
  return r.rows[0] ?? null;
}

export async function listInterventions(
  c: PoolClient,
  where: {
    sessionId?: string;
    studentId?: string;
    teacherMembershipId?: string;
    openOnly?: boolean;
  },
): Promise<InterventionDto[]> {
  const r = await c.query<InterventionRow>(
    `${INTERVENTION_SQL}
      WHERE ($1::uuid IS NULL OR ti.session_id = $1)
        AND ($2::uuid IS NULL OR ti.student_id = $2)
        AND ($3::uuid IS NULL OR ti.teacher_membership_id = $3)
        AND (NOT $4 OR ti.ended_at IS NULL)
      ORDER BY ti.started_at`,
    [
      where.sessionId ?? null,
      where.studentId ?? null,
      where.teacherMembershipId ?? null,
      where.openOnly ?? false,
    ],
  );
  const now = Date.now();
  return r.rows.map((x) => interventionDto(x, now));
}

/** 지도 종료. 결과에 따라 연결된 요청을 해결(RESOLVED) 또는 읽음 상태로 되돌린다(CONTINUE/DEFERRED). */
export async function endIntervention(
  c: PoolClient,
  academyId: string,
  row: InterventionRow,
  result: InterventionResult,
  note: string | null,
  by: string,
): Promise<void> {
  if (row.ended_at) return;
  await c.query(
    `UPDATE teaching_interventions SET ended_at = now(), result = $2, note = COALESCE($3, note) WHERE id = $1`,
    [row.id, result, note],
  );
  if (row.help_request_id) {
    const req = await loadRequest(c, row.help_request_id, true);
    if (req && ACTIVE_STATUSES.includes(req.status)) {
      if (result === 'RESOLVED') {
        await c.query(
          `UPDATE help_requests SET status = 'RESOLVED', resolved_at = now(), resolved_by_membership_id = $2, resolution = $3, revision = revision + 1 WHERE id = $1`,
          [req.id, by, note ?? '지도 완료'],
        );
        await learningEvent(c, {
          academyId,
          sessionId: req.session_id,
          studentId: req.student_id,
          actorKind: 'MEMBER',
          actorId: by,
          type: 'help.resolved',
          payload: { helpRequestId: req.id, resolution: note ?? '지도 완료' },
        });
      } else if (req.status === 'IN_SERVICE') {
        await c.query(
          `UPDATE help_requests SET status = 'ACKNOWLEDGED', revision = revision + 1 WHERE id = $1`,
          [req.id],
        );
      }
    }
  }
  await learningEvent(c, {
    academyId,
    sessionId: row.session_id,
    studentId: row.student_id,
    actorKind: 'MEMBER',
    actorId: by,
    type: 'intervention.ended',
    payload: { interventionId: row.id, result },
  });
}

export function assertActive(row: RequestRow): void {
  if (!ACTIVE_STATUSES.includes(row.status))
    throw new AppError('INVALID_TRANSITION', '이미 끝난 요청입니다.');
}

export function notFoundRequest(): never {
  throw errors.notFound('요청을 찾을 수 없습니다.');
}
