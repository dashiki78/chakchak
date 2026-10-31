import type { PoolClient } from 'pg';
import type {
  DirectorAlertDto,
  DirectorStudentDto,
  LiveStudentDto,
  ReportBlockDto,
  ReportUnitDto,
  SessionSummaryDto,
  StudentReportDto,
  SupportRequestDto,
} from '@chakchak/contracts';
import { listInterventions, listRequests } from '../help/service.js';
import { listAssignments, assignmentDto } from '../fallback/service.js';

/** 02 §8·07의 초기 경보 기준. 검증된 학습 효과 기준이 아니라 교사가 조정할 수 있는 운영 기준이다. */
export const THRESHOLDS = {
  helpWaitSec: 10 * 60,
  fallbackLongSec: 15 * 60,
  fallbackRepeat: 2,
  endSoonSec: 15 * 60,
  staleSec: 60,
};

// ---------------------------------------------------------------------------
// 지원 요청 (원장 → 강사)
// ---------------------------------------------------------------------------

interface SupportRow {
  id: string;
  session_id: string;
  student_id: string | null;
  student_name: string | null;
  note: string | null;
  created_by_name: string;
  created_at: Date;
  acknowledged_at: Date | null;
  acknowledged_by_name: string | null;
  response: string | null;
  revision: string;
}

const SUPPORT_SQL = `
  SELECT sr.id, sr.session_id, sr.student_id, s.display_name AS student_name, sr.note,
         cu.display_name AS created_by_name, sr.created_at, sr.acknowledged_at, au.display_name AS acknowledged_by_name,
         sr.response, sr.revision
    FROM support_requests sr
    LEFT JOIN students s ON s.id = sr.student_id
    JOIN memberships cm ON cm.id = sr.created_by_membership_id JOIN users cu ON cu.id = cm.user_id
    LEFT JOIN memberships am ON am.id = sr.acknowledged_by_membership_id LEFT JOIN users au ON au.id = am.user_id`;

function supportDto(r: SupportRow): SupportRequestDto {
  return {
    id: r.id,
    sessionId: r.session_id,
    studentId: r.student_id,
    studentName: r.student_name,
    note: r.note,
    createdByName: r.created_by_name,
    createdAt: r.created_at.toISOString(),
    acknowledgedAt: r.acknowledged_at?.toISOString() ?? null,
    acknowledgedByName: r.acknowledged_by_name,
    response: r.response,
    revision: Number(r.revision),
  };
}

export async function listSupportRequests(
  c: PoolClient,
  sessionId: string,
): Promise<SupportRequestDto[]> {
  const r = await c.query<SupportRow>(
    `${SUPPORT_SQL} WHERE sr.session_id = $1 ORDER BY (sr.acknowledged_at IS NULL) DESC, sr.created_at DESC`,
    [sessionId],
  );
  return r.rows.map(supportDto);
}

export async function loadSupportRequest(
  c: PoolClient,
  id: string,
  lock = false,
): Promise<(SupportRequestDto & { acknowledged: boolean }) | null> {
  const r = await c.query<SupportRow>(
    `${SUPPORT_SQL} WHERE sr.id = $1${lock ? ' FOR UPDATE OF sr' : ''}`,
    [id],
  );
  const row = r.rows[0];
  return row ? { ...supportDto(row), acknowledged: row.acknowledged_at !== null } : null;
}

// ---------------------------------------------------------------------------
// 원장 관제: 라이브 학생 → 경보가 붙은 읽기 전용 DTO
// ---------------------------------------------------------------------------

export function directorStudent(
  s: LiveStudentDto,
  sess: { endsAt: Date; status: string; requiredGoal: string | null; lastActivityAt: Date | null },
  now = Date.now(),
): DirectorStudentDto {
  const alerts: DirectorAlertDto[] = [];
  const help = s.helpRequests[0] ?? null;
  if (help && help.status !== 'IN_SERVICE' && help.waitingSeconds >= THRESHOLDS.helpWaitSec)
    alerts.push({
      code: 'HELP_WAIT_LONG',
      label: `질문 대기 ${Math.floor(help.waitingSeconds / 60)}분`,
      seconds: help.waitingSeconds,
    });
  if (help && help.overdueSeconds !== null && help.overdueSeconds > 0)
    alerts.push({
      code: 'PROMISE_OVERDUE',
      label: `재방문 약속 ${Math.floor(help.overdueSeconds / 60)}분 초과`,
      seconds: help.overdueSeconds,
    });
  const fb = s.fallback.active;
  if (fb && fb.elapsedSeconds >= THRESHOLDS.fallbackLongSec)
    alerts.push({
      code: 'FALLBACK_LONG',
      label: `대체학습 ${Math.floor(fb.elapsedSeconds / 60)}분째`,
      seconds: fb.elapsedSeconds,
    });
  if (s.fallback.completedCount + (fb ? 1 : 0) >= THRESHOLDS.fallbackRepeat)
    alerts.push({
      code: 'FALLBACK_REPEAT',
      label: `대체학습 ${s.fallback.completedCount + (fb ? 1 : 0)}회`,
      seconds: s.fallback.totalSeconds,
    });
  if (fb?.returnPending)
    alerts.push({ code: 'RETURN_PENDING', label: '복귀 명령 전달 대기', seconds: null });
  if (
    !fb &&
    s.fallback.exhaustedAt &&
    s.fallback.eligibleUnits === 0 &&
    (s.helpRequests.length > 0 || s.awaitingReview)
  )
    alerts.push({ code: 'FALLBACK_EXHAUSTED', label: '대체 자료 소진', seconds: null });
  const secondsLeft = (sess.endsAt.getTime() - now) / 1000;
  if (s.awaitingReview && sess.status !== 'ENDED' && secondsLeft <= THRESHOLDS.endSoonSec)
    alerts.push({
      code: 'REVIEW_BEFORE_END',
      label: '종료 전 강사 확인 남음',
      seconds: Math.max(0, Math.floor(secondsLeft)),
    });
  const connection: DirectorStudentDto['connection'] = !s.device
    ? 'NO_DEVICE'
    : s.device.online
      ? 'ONLINE'
      : 'UNKNOWN';
  if (connection === 'UNKNOWN')
    alerts.push({ code: 'CONNECTION_UNKNOWN', label: '연결 끊김·상태 불명', seconds: null });
  const noActivity =
    s.planStatus === 'PUBLISHED' &&
    !s.activity &&
    s.outline.some((o) => o.status !== 'COMPLETED' && o.status !== 'DEFERRED');
  if (noActivity) alerts.push({ code: 'NO_ACTIVITY', label: '수행 과제 없음', seconds: null });
  const a = s.activity;
  return {
    sessionStudentId: s.sessionStudentId,
    studentId: s.studentId,
    displayName: s.displayName,
    planStatus: s.planStatus,
    requiredGoal: sess.requiredGoal,
    connection,
    deviceName: s.device?.deviceName ?? null,
    lastSeenAt: s.device?.lastSeenAt ?? null,
    activity: a
      ? {
          blockExecutionId: a.blockExecutionId,
          blockKind: a.blockKind,
          blockTitle: a.blockTitle,
          unitLabel: a.unit?.label ?? null,
          unitStatus: a.unit?.status ?? null,
          isFallback: !!a.fallback,
          attempt: a.unit
            ? {
                inkDocumentId: a.unit.attempt.inkDocumentId,
                logicalWidth: a.unit.logicalWidth,
                logicalHeight: a.unit.logicalHeight,
                backgroundAssetId: a.unit.backgroundAssetId,
              }
            : null,
        }
      : null,
    progress: {
      total: s.outline.filter((o) => !o.fallback).length,
      completed: s.outline.filter((o) => !o.fallback && o.status === 'COMPLETED').length,
      deferred: s.outline.filter((o) => !o.fallback && o.status === 'DEFERRED').length,
    },
    // 라이브 DTO는 ‘확인 대기 단위가 있다’만 알려 주므로 1로 표시한다 (단위별 집계는 수업 기록에서)
    awaitingReviewCount: s.awaitingReview ? 1 : 0,
    helpWaiting: help
      ? {
          id: help.id,
          kind: help.kind,
          status: help.status,
          label: help.label,
          waitingSeconds: help.waitingSeconds,
          overdueSeconds: help.overdueSeconds,
          promisedAt: help.promisedAt,
        }
      : null,
    intervention: s.intervention
      ? { teacherName: s.intervention.teacherName, startedAt: s.intervention.startedAt }
      : null,
    fallback: fb
      ? {
          status: fb.status,
          kind: fb.kind,
          elapsedSeconds: fb.elapsedSeconds,
          returnPending: fb.returnPending,
          blockTitle: fb.blockTitle,
        }
      : null,
    fallbackCompletedCount: s.fallback.completedCount,
    fallbackTotalSeconds: s.fallback.totalSeconds,
    lastActivityAt: sess.lastActivityAt?.toISOString() ?? null,
    alerts,
  };
}

/** 학생별 마지막 활동 시각: 학습 이벤트 또는 필기 문서 갱신 중 최신. */
export async function lastActivityAt(
  c: PoolClient,
  sessionId: string,
  studentId: string,
): Promise<Date | null> {
  const r = await c.query<{ at: Date | null }>(
    `SELECT greatest(
        (SELECT max(occurred_at) FROM learning_events WHERE session_id = $1 AND student_id = $2),
        (SELECT max(d.updated_at) FROM ink_documents d JOIN ink_layers l ON l.document_id = d.id WHERE l.owner_student_id = $2)
      ) AS at`,
    [sessionId, studentId],
  );
  return r.rows[0]?.at ?? null;
}

export async function requiredGoalOf(
  c: PoolClient,
  sessionStudentId: string,
): Promise<string | null> {
  const r = await c.query<{ required_goal: string | null }>(
    `SELECT required_goal FROM student_plans WHERE session_student_id = $1`,
    [sessionStudentId],
  );
  return r.rows[0]?.required_goal ?? null;
}

// ---------------------------------------------------------------------------
// 종료 보고
// ---------------------------------------------------------------------------

interface SummaryRow {
  completed_range: string | null;
  unresolved_notes: string | null;
  rpm_homework: string | null;
  next_start: string | null;
  finalized_at: Date | null;
  finalized_by_name: string | null;
  revision: string;
}

export async function loadSummary(
  c: PoolClient,
  sessionStudentId: string,
): Promise<SessionSummaryDto | null> {
  const r = await c.query<SummaryRow>(
    `SELECT ss.completed_range, ss.unresolved_notes, ss.rpm_homework, ss.next_start, ss.finalized_at,
            u.display_name AS finalized_by_name, ss.revision
       FROM session_summaries ss
       LEFT JOIN memberships m ON m.id = ss.finalized_by_membership_id LEFT JOIN users u ON u.id = m.user_id
      WHERE ss.session_student_id = $1`,
    [sessionStudentId],
  );
  const x = r.rows[0];
  if (!x) return null;
  return {
    completedRange: x.completed_range,
    unresolvedNotes: x.unresolved_notes,
    rpmHomework: x.rpm_homework,
    nextStart: x.next_start,
    finalizedAt: x.finalized_at?.toISOString() ?? null,
    finalizedByName: x.finalized_by_name,
    revision: Number(x.revision),
  };
}

export async function studentReport(
  c: PoolClient,
  sessionId: string,
  ss: {
    session_student_id: string;
    student_id: string;
    display_name: string;
    attendance: StudentReportDto['attendance'];
    plan_status: StudentReportDto['planStatus'];
    required_goal: string | null;
    optional_goal: string | null;
  },
): Promise<StudentReportDto> {
  const blocks = await c.query<{
    id: string;
    kind: ReportBlockDto['kind'];
    title: string;
    status: ReportBlockDto['status'];
    is_fallback: boolean;
    ordinal: number | null;
    created_at: Date;
  }>(
    `SELECT be.id, bt.kind, bv.title_snapshot AS title, be.status, (be.plan_block_id IS NULL) AS is_fallback, pb.ordinal, be.created_at
       FROM block_executions be
       JOIN block_versions bv ON bv.id = be.block_version_id
       JOIN block_templates bt ON bt.id = bv.template_id
       LEFT JOIN plan_blocks pb ON pb.id = be.plan_block_id
      WHERE be.session_student_id = $1
      ORDER BY (be.plan_block_id IS NULL), pb.ordinal, be.created_at`,
    [ss.session_student_id],
  );
  const out: ReportBlockDto[] = [];
  let wrongTotal = 0;
  const tr = { passed: 0, retry: 0, deferred: 0 };
  let units = 0;
  let unitsCompleted = 0;
  for (const b of blocks.rows) {
    const us = await c.query<{
      id: string;
      label: string;
      unit_kind: ReportUnitDto['unitKind'];
      status: ReportUnitDto['status'];
      teacher_result: ReportUnitDto['teacherResult'];
      attempts: string;
      self_result: ReportUnitDto['selfResult'];
      wrong_count: string;
    }>(
      `SELECT ue.id, bu.label, bu.unit_kind, ue.status, ue.teacher_result,
              (SELECT count(*) FROM attempts a WHERE a.unit_execution_id = ue.id) AS attempts,
              (SELECT a.self_result FROM attempts a WHERE a.id = ue.current_attempt_id) AS self_result,
              (SELECT count(*) FROM attempts a WHERE a.unit_execution_id = ue.id AND a.self_result = 'INCORRECT') AS wrong_count
         FROM unit_executions ue JOIN block_units bu ON bu.id = ue.block_unit_id
        WHERE ue.block_execution_id = $1 ORDER BY bu.ordinal`,
      [b.id],
    );
    const unitDtos: ReportUnitDto[] = us.rows.map((u) => ({
      unitExecutionId: u.id,
      label: u.label,
      unitKind: u.unit_kind,
      status: u.status,
      teacherResult: u.teacher_result,
      attempts: Number(u.attempts),
      selfResult: u.self_result,
      wrongCount: Number(u.wrong_count),
    }));
    for (const u of unitDtos) {
      wrongTotal += u.wrongCount;
      if (u.teacherResult === 'PASSED') tr.passed++;
      else if (u.teacherResult === 'RETRY') tr.retry++;
      else if (u.teacherResult === 'DEFERRED') tr.deferred++;
    }
    units += unitDtos.length;
    unitsCompleted += unitDtos.filter((u) => u.status === 'COMPLETED').length;
    out.push({
      blockExecutionId: b.id,
      kind: b.kind,
      title: b.title,
      status: b.status,
      isFallback: b.is_fallback,
      unitsTotal: unitDtos.length,
      unitsCompleted: unitDtos.filter((u) => u.status === 'COMPLETED').length,
      units: unitDtos,
    });
  }
  const planBlocks = out.filter((b) => !b.isFallback);
  const firstOpen = planBlocks.find((b) => b.status !== 'COMPLETED');
  let suggested: string | null = null;
  if (firstOpen) {
    const unit = firstOpen.units.find((u) => u.status !== 'COMPLETED');
    suggested = `${firstOpen.title}${unit ? ` · ${unit.label}` : ''}${firstOpen.status === 'DEFERRED' ? ' (이월)' : ''}`;
  }
  const help = await listRequests(c, { sessionId, studentId: ss.student_id, activeOnly: true });
  const interventions = await listInterventions(c, { sessionId, studentId: ss.student_id });
  const fbRows = await listAssignments(c, ss.session_student_id);
  const fbs = fbRows.map((r) => assignmentDto(r));
  const resumed = new Set(fbRows.map((r) => r.resumes_assignment_id).filter(Boolean));
  return {
    sessionStudentId: ss.session_student_id,
    studentId: ss.student_id,
    displayName: ss.display_name,
    attendance: ss.attendance,
    planStatus: ss.plan_status,
    requiredGoal: ss.required_goal,
    optionalGoal: ss.optional_goal,
    blocks: out,
    totals: {
      blocks: planBlocks.length,
      blocksCompleted: planBlocks.filter((b) => b.status === 'COMPLETED').length,
      blocksDeferred: planBlocks.filter((b) => b.status === 'DEFERRED').length,
      units,
      unitsCompleted,
      wrongCount: wrongTotal,
      ...tr,
    },
    unresolvedHelp: help.map((h) => ({
      id: h.id,
      kind: h.kind,
      status: h.status,
      label: h.label,
      requestedAt: h.requestedAt,
      waitingSeconds: h.waitingSeconds,
    })),
    interventions: {
      count: interventions.length,
      seconds: interventions.reduce((s, i) => s + i.durationSeconds, 0),
    },
    fallback: {
      completed: fbs.filter((f) => f.status === 'COMPLETED' || f.status === 'RETURNED').length,
      paused: fbs.filter((f) => f.status === 'PAUSED' && !resumed.has(f.id)).length,
      seconds: fbs.filter((f) => f.startedAt).reduce((s, f) => s + f.elapsedSeconds, 0),
    },
    suggestedNextStart: suggested,
    summary: await loadSummary(c, ss.session_student_id),
  };
}
