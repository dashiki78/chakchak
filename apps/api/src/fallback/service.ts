import type { PoolClient } from 'pg';
import type {
  BlockKind,
  FallbackAssignmentDto,
  FallbackAssignmentStatus,
  FallbackCandidateDto,
  FallbackKind,
  FallbackPolicyDto,
  LiveFallbackDto,
  UnitKind,
  UpdateFallbackPolicyRequest,
} from '@chakchak/contracts';
import { createFallbackExecution } from '../db/assign.js';
import { AppError, errors } from '../errors.js';
import { learningEvent } from '../lib/events.js';

/**
 * 사전 대체학습 (02 §7, ADR-013).
 *  - 후보: 학생별 계획에 붙는 정책 하나 + 순서 있는 후보(게시된 문제 블록 버전, 선택 단위, 기학습 확인).
 *  - 배정: 확인된 후보를 순서대로 보며, 그 학생이 아직 보지 않은(노출·시작·예약·오늘 계획 어디에도 없는) 문항만으로 된
 *    첫 단위를 예약하고 수행을 만든다. 예약은 (학생, 원본 문항) 유일 인덱스로 경합을 막는다 (FALL-02).
 *  - 표시 확인(rendered) 시 노출 처리, 완료 시 다음 새 단위 자동 배정(조건이 유지되면), 소진 시 경보.
 *  - 원래 과제는 손대지 않는다. resume_pointer에 원래 위치를 남기고 복귀 명령은 학생 기기가 적용을 확인해야 끝난다.
 */

export interface PolicyRow {
  id: string;
  plan_id: string;
  trigger: 'ON_HELP_WAIT' | 'MANUAL_ONLY';
  auto_enabled: boolean;
  exhausted_at: Date | null;
  revision: string;
}

export interface CandidateRow {
  id: string;
  priority: number;
  block_version_id: string;
  selected_unit_ids: string[] | null;
  teacher_verified_prior_learning: boolean;
  range_tag: string | null;
  kind: BlockKind;
  title: string;
  version: number;
  version_status: string;
  unit_count: string;
}

export interface AssignmentRow {
  id: string;
  session_student_id: string;
  student_id: string;
  session_id: string;
  policy_id: string | null;
  candidate_id: string | null;
  kind: FallbackKind;
  resumes_assignment_id: string | null;
  origin_help_request_id: string | null;
  origin_block_execution_id: string | null;
  origin_unit_execution_id: string | null;
  resume_pointer: Record<string, unknown>;
  chosen_block_version_id: string;
  chosen_unit_id: string;
  status: FallbackAssignmentStatus;
  created_by_actor_kind: 'MEMBER' | 'SYSTEM';
  reserved_at: Date;
  rendered_at: Date | null;
  started_at: Date | null;
  completed_at: Date | null;
  paused_at: Date | null;
  returned_at: Date | null;
  canceled_at: Date | null;
  return_command_id: string | null;
  return_requested_at: Date | null;
  return_applied_at: Date | null;
  revision: string;
  block_execution_id: string | null;
  unit_execution_id: string | null;
  block_title: string;
  unit_label: string;
  unit_kind: UnitKind;
}

const ASSIGNMENT_SQL = `
  SELECT fa.id, fa.session_student_id, ss.student_id, ss.session_id, fa.policy_id, fa.candidate_id, fa.kind,
         fa.resumes_assignment_id, fa.origin_help_request_id, fa.origin_block_execution_id, fa.origin_unit_execution_id,
         fa.resume_pointer, fa.chosen_block_version_id, fa.chosen_unit_id, fa.status, fa.created_by_actor_kind,
         fa.reserved_at, fa.rendered_at, fa.started_at, fa.completed_at, fa.paused_at, fa.returned_at, fa.canceled_at,
         fa.return_command_id, fa.return_requested_at, fa.return_applied_at, fa.revision,
         be.id AS block_execution_id,
         (SELECT ue.id FROM unit_executions ue WHERE ue.block_execution_id = be.id ORDER BY ue.created_at LIMIT 1) AS unit_execution_id,
         bv.title_snapshot AS block_title, bu.label AS unit_label, bu.unit_kind
    FROM fallback_assignments fa
    JOIN session_students ss ON ss.id = fa.session_student_id
    JOIN block_versions bv ON bv.id = fa.chosen_block_version_id
    JOIN block_units bu ON bu.id = fa.chosen_unit_id
    LEFT JOIN block_executions be ON be.fallback_assignment_id = fa.id`;

export async function loadAssignment(
  c: PoolClient,
  id: string,
  lock = false,
): Promise<AssignmentRow | null> {
  const r = await c.query<AssignmentRow>(
    `${ASSIGNMENT_SQL} WHERE fa.id = $1${lock ? ' FOR UPDATE OF fa' : ''}`,
    [id],
  );
  return r.rows[0] ?? null;
}

/** 학생의 진행 중(RESERVED/ACTIVE) 배정. 학생당 하나다. */
export async function loadActiveAssignment(
  c: PoolClient,
  sessionStudentId: string,
): Promise<AssignmentRow | null> {
  const r = await c.query<AssignmentRow>(
    `${ASSIGNMENT_SQL} WHERE fa.session_student_id = $1 AND fa.status IN ('RESERVED', 'ACTIVE') LIMIT 1`,
    [sessionStudentId],
  );
  return r.rows[0] ?? null;
}

export async function assignmentOfBlockExecution(
  c: PoolClient,
  blockExecutionId: string,
): Promise<AssignmentRow | null> {
  const r = await c.query<AssignmentRow>(`${ASSIGNMENT_SQL} WHERE be.id = $1`, [blockExecutionId]);
  return r.rows[0] ?? null;
}

export async function listAssignments(
  c: PoolClient,
  sessionStudentId: string,
): Promise<AssignmentRow[]> {
  const r = await c.query<AssignmentRow>(
    `${ASSIGNMENT_SQL} WHERE fa.session_student_id = $1 ORDER BY fa.created_at`,
    [sessionStudentId],
  );
  return r.rows;
}

function endOf(r: AssignmentRow): Date | null {
  return r.completed_at ?? r.paused_at ?? r.returned_at ?? r.canceled_at ?? null;
}

export function assignmentDto(r: AssignmentRow, now = Date.now()): FallbackAssignmentDto {
  const start = (r.started_at ?? r.reserved_at).getTime();
  const end = endOf(r)?.getTime() ?? now;
  return {
    id: r.id,
    sessionStudentId: r.session_student_id,
    studentId: r.student_id,
    kind: r.kind,
    status: r.status,
    blockExecutionId: r.block_execution_id ?? '',
    unitExecutionId: r.unit_execution_id ?? '',
    blockTitle: r.block_title,
    unitLabel: r.unit_label,
    unitKind: r.unit_kind,
    originHelpRequestId: r.origin_help_request_id,
    originUnitExecutionId: r.origin_unit_execution_id,
    originBlockExecutionId: r.origin_block_execution_id,
    resumesAssignmentId: r.resumes_assignment_id,
    createdBy: r.created_by_actor_kind,
    reservedAt: r.reserved_at.toISOString(),
    renderedAt: r.rendered_at?.toISOString() ?? null,
    startedAt: r.started_at?.toISOString() ?? null,
    completedAt: r.completed_at?.toISOString() ?? null,
    pausedAt: r.paused_at?.toISOString() ?? null,
    returnedAt: r.returned_at?.toISOString() ?? null,
    canceledAt: r.canceled_at?.toISOString() ?? null,
    returnPending: !!r.return_command_id && !r.return_applied_at && !endOf(r),
    returnCommandId: r.return_command_id,
    returnRequestedAt: r.return_requested_at?.toISOString() ?? null,
    returnAppliedAt: r.return_applied_at?.toISOString() ?? null,
    elapsedSeconds: Math.max(0, Math.floor((end - start) / 1000)),
    revision: Number(r.revision),
  };
}

// ---------------------------------------------------------------------------
// 정책·후보
// ---------------------------------------------------------------------------

export async function loadPolicyByPlan(c: PoolClient, planId: string): Promise<PolicyRow | null> {
  const r = await c.query<PolicyRow>(
    `SELECT id, plan_id, trigger, auto_enabled, exhausted_at, revision FROM fallback_policies WHERE plan_id = $1`,
    [planId],
  );
  return r.rows[0] ?? null;
}

export async function loadPolicyBySessionStudent(
  c: PoolClient,
  sessionStudentId: string,
): Promise<(PolicyRow & { student_id: string; session_id: string }) | null> {
  const r = await c.query<PolicyRow & { student_id: string; session_id: string }>(
    `SELECT fp.id, fp.plan_id, fp.trigger, fp.auto_enabled, fp.exhausted_at, fp.revision, ss.student_id, ss.session_id
       FROM fallback_policies fp
       JOIN student_plans sp ON sp.id = fp.plan_id
       JOIN session_students ss ON ss.id = sp.session_student_id
      WHERE sp.session_student_id = $1`,
    [sessionStudentId],
  );
  return r.rows[0] ?? null;
}

export async function listCandidates(c: PoolClient, policyId: string): Promise<CandidateRow[]> {
  const r = await c.query<CandidateRow>(
    `SELECT fc.id, fc.priority, fc.block_version_id, fc.selected_unit_ids, fc.teacher_verified_prior_learning, fc.range_tag,
            bt.kind, bv.title_snapshot AS title, bv.version, bv.status AS version_status,
            (SELECT count(*) FROM block_units u WHERE u.block_version_id = bv.id) AS unit_count
       FROM fallback_candidates fc
       JOIN block_versions bv ON bv.id = fc.block_version_id
       JOIN block_templates bt ON bt.id = bv.template_id
      WHERE fc.policy_id = $1 ORDER BY fc.priority`,
    [policyId],
  );
  return r.rows;
}

/**
 * 후보 안에서 이 학생에게 배정 가능한 단위 ID (단위 순서대로).
 * 단위의 모든 문항이 (1) 노출 이력 없음 (2) 활성 예약 없음 (3) 이 학생의 다른 수행에서 시작된 적 없음
 * (4) 오늘 계획의 수행에 들어 있지 않음 이어야 한다 (02 §7 ‘단위에 여러 문항이 있으면 모두 미노출’).
 * 문항이 연결되지 않은 단위는 동일성을 판단할 수 없으므로 제외한다.
 */
export async function eligibleUnits(
  c: PoolClient,
  studentId: string,
  sessionStudentId: string,
  cand: Pick<CandidateRow, 'block_version_id' | 'selected_unit_ids'>,
): Promise<{ unitId: string; stableProblemIds: string[] }[]> {
  const r = await c.query<{ unit_id: string; spids: string[]; blocked: boolean }>(
    `WITH units AS (
       SELECT u.id, u.ordinal FROM block_units u
        WHERE u.block_version_id = $3 AND ($4::uuid[] IS NULL OR u.id = ANY($4::uuid[]))
     ),
     probs AS (
       SELECT un.id AS unit_id, un.ordinal, ps.stable_problem_id
         FROM units un
         JOIN unit_problems up ON up.unit_id = un.id
         JOIN problem_sources ps ON ps.id = up.problem_source_id
     )
     SELECT p.unit_id,
            array_agg(DISTINCT p.stable_problem_id) AS spids,
            bool_or(
              EXISTS (SELECT 1 FROM problem_exposures e WHERE e.student_id = $1 AND e.stable_problem_id = p.stable_problem_id)
              OR EXISTS (SELECT 1 FROM problem_reservations r WHERE r.student_id = $1 AND r.stable_problem_id = p.stable_problem_id AND r.released_at IS NULL)
              OR EXISTS (
                SELECT 1 FROM unit_executions ue
                  JOIN block_executions be ON be.id = ue.block_execution_id
                  JOIN session_students ss ON ss.id = be.session_student_id
                  JOIN unit_problems up2 ON up2.unit_id = ue.block_unit_id
                  JOIN problem_sources ps2 ON ps2.id = up2.problem_source_id
                 WHERE ss.student_id = $1 AND ps2.stable_problem_id = p.stable_problem_id
                   AND (ue.status <> 'READY' OR (be.session_student_id = $2 AND be.plan_block_id IS NOT NULL))
              )
            ) AS blocked
       FROM probs p
      GROUP BY p.unit_id, p.ordinal
      ORDER BY p.ordinal`,
    [studentId, sessionStudentId, cand.block_version_id, cand.selected_unit_ids],
  );
  return r.rows
    .filter((x) => !x.blocked)
    .map((x) => ({ unitId: x.unit_id, stableProblemIds: x.spids }));
}

export async function candidateDtos(
  c: PoolClient,
  policy: PolicyRow,
  studentId: string,
  sessionStudentId: string,
): Promise<FallbackCandidateDto[]> {
  const rows = await listCandidates(c, policy.id);
  const out: FallbackCandidateDto[] = [];
  for (const r of rows) {
    const elig =
      r.version_status === 'PUBLISHED'
        ? await eligibleUnits(c, studentId, sessionStudentId, r)
        : [];
    out.push({
      id: r.id,
      priority: r.priority,
      blockVersionId: r.block_version_id,
      kind: r.kind,
      title: r.title,
      version: r.version,
      versionStatus: r.version_status,
      unitCount: Number(r.unit_count),
      selectedUnitIds: r.selected_unit_ids,
      teacherVerifiedPriorLearning: r.teacher_verified_prior_learning,
      rangeTag: r.range_tag,
      eligibleUnits: elig.length,
    });
  }
  return out;
}

export async function policyDto(
  c: PoolClient,
  planId: string,
  studentId: string,
  sessionStudentId: string,
): Promise<FallbackPolicyDto> {
  const p = await loadPolicyByPlan(c, planId);
  if (!p)
    return {
      id: null,
      planId,
      autoEnabled: false,
      trigger: 'ON_HELP_WAIT',
      revision: 0,
      exhaustedAt: null,
      candidates: [],
    };
  return {
    id: p.id,
    planId,
    autoEnabled: p.auto_enabled,
    trigger: p.trigger,
    revision: Number(p.revision),
    exhaustedAt: p.exhausted_at?.toISOString() ?? null,
    candidates: await candidateDtos(c, p, studentId, sessionStudentId),
  };
}

/** 정책·후보 저장 (계획 게시 여부와 무관하게 언제든). 후보는 게시된 문제 블록 버전만 받는다. */
export async function savePolicy(
  c: PoolClient,
  academyId: string,
  planId: string,
  body: UpdateFallbackPolicyRequest,
): Promise<PolicyRow> {
  const cur = await loadPolicyByPlan(c, planId);
  if (Number(cur?.revision ?? 0) !== body.expectedRevision)
    throw new AppError(
      'REVISION_CONFLICT',
      '대체학습 설정이 다른 곳에서 바뀌었습니다. 다시 불러와 주세요.',
      {
        details: { currentRevision: Number(cur?.revision ?? 0) },
      },
    );
  const ids = [...new Set(body.candidates.map((x) => x.blockVersionId))];
  if (ids.length) {
    const v = await c.query<{ id: string; status: string; kind: BlockKind; title: string }>(
      `SELECT bv.id, bv.status, bt.kind, bv.title_snapshot AS title
         FROM block_versions bv JOIN block_templates bt ON bt.id = bv.template_id WHERE bv.id = ANY($1::uuid[])`,
      [ids],
    );
    const map = new Map(v.rows.map((x) => [x.id, x]));
    for (const id of ids) {
      const x = map.get(id);
      if (!x) throw errors.notFound('후보 블록을 찾을 수 없습니다.');
      if (x.kind !== 'SINGLE_PROBLEM' && x.kind !== 'INDEPENDENT_SET')
        throw errors.validation(
          { blockVersionId: id },
          `‘${x.title}’은(는) 문제 블록이 아니라 대체 후보로 쓸 수 없습니다.`,
        );
      if (x.status !== 'PUBLISHED')
        throw errors.validation(
          { blockVersionId: id },
          `‘${x.title}’은(는) 아직 게시되지 않았습니다. 게시된 블록만 후보가 됩니다.`,
        );
    }
    for (const cand of body.candidates) {
      if (!cand.selectedUnitIds?.length) continue;
      const u = await c.query(
        `SELECT count(*)::int AS n FROM block_units WHERE block_version_id = $1 AND id = ANY($2::uuid[])`,
        [cand.blockVersionId, cand.selectedUnitIds],
      );
      if ((u.rows[0] as { n: number }).n !== cand.selectedUnitIds.length)
        throw errors.validation(
          { blockVersionId: cand.blockVersionId },
          '선택한 단위가 블록과 맞지 않습니다.',
        );
    }
  }
  let policy: PolicyRow;
  if (cur) {
    const r = await c.query<PolicyRow>(
      `UPDATE fallback_policies SET auto_enabled = $2, revision = revision + 1 WHERE id = $1
       RETURNING id, plan_id, trigger, auto_enabled, exhausted_at, revision`,
      [cur.id, body.autoEnabled],
    );
    policy = r.rows[0]!;
    // 지난 배정의 후보 참조는 비우고(이력은 배정 행에 남는다) 후보 목록을 통째로 바꾼다
    await c.query(
      `UPDATE fallback_assignments SET candidate_id = NULL WHERE candidate_id IN (SELECT id FROM fallback_candidates WHERE policy_id = $1)`,
      [cur.id],
    );
    await c.query(`DELETE FROM fallback_candidates WHERE policy_id = $1`, [cur.id]);
  } else {
    const r = await c.query<PolicyRow>(
      `INSERT INTO fallback_policies (academy_id, plan_id, auto_enabled, revision) VALUES ($1, $2, $3, 1)
       RETURNING id, plan_id, trigger, auto_enabled, exhausted_at, revision`,
      [academyId, planId, body.autoEnabled],
    );
    policy = r.rows[0]!;
  }
  let i = 0;
  for (const cand of body.candidates) {
    await c.query(
      `INSERT INTO fallback_candidates (academy_id, policy_id, block_version_id, selected_unit_ids, priority, teacher_verified_prior_learning, range_tag)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        academyId,
        policy.id,
        cand.blockVersionId,
        cand.selectedUnitIds?.length ? cand.selectedUnitIds : null,
        i++,
        cand.teacherVerifiedPriorLearning,
        cand.rangeTag,
      ],
    );
  }
  return policy;
}

// ---------------------------------------------------------------------------
// 배정
// ---------------------------------------------------------------------------

export interface OriginPointer {
  blockExecutionId: string | null;
  unitExecutionId: string | null;
  attemptId: string | null;
  blockTitle: string | null;
  unitLabel: string | null;
  unitStatus: string | null;
  inkLatestSeq: number | null;
}

export class NoEligibleFallback extends AppError {
  constructor(message: string) {
    super('NO_ELIGIBLE_FALLBACK', message);
  }
}

/** 학생 행을 잠가 같은 학생에 대한 배정을 직렬화한다 (FALL-02). */
async function lockStudentRow(c: PoolClient, sessionStudentId: string): Promise<void> {
  await c.query(`SELECT 1 FROM session_students WHERE id = $1 FOR UPDATE`, [sessionStudentId]);
}

/**
 * 새 문제 배정 (FALL-01/02/05). 확인된 후보를 순서대로 보고 첫 배정 가능 단위를 예약한다.
 * 후보가 없으면 정책에 소진 시각을 남기고 NO_ELIGIBLE_FALLBACK.
 */
export async function assignNew(
  c: PoolClient,
  input: {
    academyId: string;
    sessionStudentId: string;
    studentId: string;
    sessionId: string;
    by: 'MEMBER' | 'SYSTEM';
    membershipId: string | null;
    originHelpRequestId: string | null;
    origin: OriginPointer;
  },
): Promise<AssignmentRow> {
  await lockStudentRow(c, input.sessionStudentId);
  const active = await loadActiveAssignment(c, input.sessionStudentId);
  if (active)
    throw new AppError('INVALID_TRANSITION', '이미 진행 중인 대체학습이 있습니다.', {
      details: { assignmentId: active.id },
    });
  const policy = await loadPolicyBySessionStudent(c, input.sessionStudentId);
  const candidates = policy ? await listCandidates(c, policy.id) : [];
  const usable = candidates.filter(
    (x) => x.teacher_verified_prior_learning && x.version_status === 'PUBLISHED',
  );
  for (const cand of usable) {
    const units = await eligibleUnits(c, input.studentId, input.sessionStudentId, cand);
    for (const u of units) {
      // 예약 삽입. 다른 트랜잭션이 먼저 예약했으면 유일 인덱스에 걸려 다음 단위로 넘어간다
      await c.query('SAVEPOINT reserve');
      try {
        const tmp = await c.query<{ id: string }>(
          `INSERT INTO fallback_assignments (academy_id, session_student_id, policy_id, candidate_id, kind, origin_help_request_id,
              origin_block_execution_id, origin_unit_execution_id, resume_pointer, chosen_block_version_id, chosen_unit_id,
              created_by_actor_kind, created_by_membership_id)
           VALUES ($1, $2, $3, $4, 'NEW', $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
          [
            input.academyId,
            input.sessionStudentId,
            policy!.id,
            cand.id,
            input.originHelpRequestId,
            input.origin.blockExecutionId,
            input.origin.unitExecutionId,
            JSON.stringify(input.origin),
            cand.block_version_id,
            u.unitId,
            input.by,
            input.membershipId,
          ],
        );
        for (const spid of u.stableProblemIds)
          await c.query(
            `INSERT INTO problem_reservations (academy_id, student_id, stable_problem_id, fallback_assignment_id) VALUES ($1, $2, $3, $4)`,
            [input.academyId, input.studentId, spid, tmp.rows[0]!.id],
          );
        await c.query('RELEASE SAVEPOINT reserve');
        const ex = await createFallbackExecution(c, {
          academyId: input.academyId,
          sessionStudentId: input.sessionStudentId,
          studentId: input.studentId,
          assignmentId: tmp.rows[0]!.id,
          blockVersionId: cand.block_version_id,
          unitId: u.unitId,
        });
        if (policy!.exhausted_at)
          await c.query(`UPDATE fallback_policies SET exhausted_at = NULL WHERE id = $1`, [
            policy!.id,
          ]);
        await learningEvent(c, {
          academyId: input.academyId,
          sessionId: input.sessionId,
          studentId: input.studentId,
          actorKind: input.by,
          actorId: input.membershipId,
          type: 'fallback.assigned',
          payload: {
            assignmentId: tmp.rows[0]!.id,
            kind: 'NEW',
            blockVersionId: cand.block_version_id,
            unitId: u.unitId,
            unitExecutionId: ex.unitExecutionId,
            originHelpRequestId: input.originHelpRequestId,
          },
        });
        return (await loadAssignment(c, tmp.rows[0]!.id))!;
      } catch (e) {
        if ((e as { code?: string }).code === '23505') {
          await c.query('ROLLBACK TO SAVEPOINT reserve');
          continue;
        }
        throw e;
      }
    }
  }
  if (policy)
    await c.query(`UPDATE fallback_policies SET exhausted_at = now() WHERE id = $1`, [policy.id]);
  await learningEvent(c, {
    academyId: input.academyId,
    sessionId: input.sessionId,
    studentId: input.studentId,
    actorKind: input.by,
    actorId: input.membershipId,
    type: 'fallback.exhausted',
    payload: { candidates: usable.length, originHelpRequestId: input.originHelpRequestId },
  });
  throw new NoEligibleFallback(
    usable.length
      ? '배정할 새 문제가 남아 있지 않습니다. 후보를 더 추가하거나 직접 지도해 주세요.'
      : '기학습 범위를 확인한 대체 후보가 없습니다. 계획 화면에서 후보를 추가해 주세요.',
  );
}

/** 중단한 대체 단위 이어 풀기 (FALL-06). 새 노출·예약을 만들지 않고 같은 수행을 다시 가리킨다. */
export async function assignResume(
  c: PoolClient,
  input: {
    academyId: string;
    sessionStudentId: string;
    studentId: string;
    sessionId: string;
    membershipId: string;
    assignmentId: string;
    origin: OriginPointer;
  },
): Promise<AssignmentRow> {
  await lockStudentRow(c, input.sessionStudentId);
  const active = await loadActiveAssignment(c, input.sessionStudentId);
  if (active)
    throw new AppError('INVALID_TRANSITION', '이미 진행 중인 대체학습이 있습니다.', {
      details: { assignmentId: active.id },
    });
  const prev = await loadAssignment(c, input.assignmentId, true);
  if (!prev || prev.session_student_id !== input.sessionStudentId)
    throw errors.notFound('이어 풀 대체 단위를 찾을 수 없습니다.');
  if (prev.status !== 'PAUSED' || !prev.block_execution_id)
    throw new AppError('INVALID_TRANSITION', '중단된 대체 단위만 이어 풀 수 있습니다.');
  const ins = await c.query<{ id: string }>(
    `INSERT INTO fallback_assignments (academy_id, session_student_id, policy_id, candidate_id, kind, resumes_assignment_id,
        origin_help_request_id, origin_block_execution_id, origin_unit_execution_id, resume_pointer, chosen_block_version_id, chosen_unit_id,
        status, created_by_actor_kind, created_by_membership_id, rendered_at, started_at)
     VALUES ($1, $2, $3, $4, 'RESUME', $5, $6, $7, $8, $9, $10, $11, 'ACTIVE', 'MEMBER', $12, now(), now()) RETURNING id`,
    [
      input.academyId,
      input.sessionStudentId,
      prev.policy_id,
      prev.candidate_id,
      prev.id,
      prev.origin_help_request_id,
      input.origin.blockExecutionId,
      input.origin.unitExecutionId,
      JSON.stringify(input.origin),
      prev.chosen_block_version_id,
      prev.chosen_unit_id,
      input.membershipId,
    ],
  );
  // 수행을 새 배정으로 옮긴다. 원래 배정은 PAUSED로 남아 이력이 된다
  await c.query(`UPDATE block_executions SET fallback_assignment_id = $2 WHERE id = $1`, [
    prev.block_execution_id,
    ins.rows[0]!.id,
  ]);
  await learningEvent(c, {
    academyId: input.academyId,
    sessionId: input.sessionId,
    studentId: input.studentId,
    actorKind: 'MEMBER',
    actorId: input.membershipId,
    type: 'fallback.resumed',
    payload: { assignmentId: ins.rows[0]!.id, resumes: prev.id, unitId: prev.chosen_unit_id },
  });
  return (await loadAssignment(c, ins.rows[0]!.id))!;
}

/** 학생 기기가 단위를 표시했다 → 노출 기록. 대체 배정이면 RESERVED→ACTIVE, 예약은 노출로 전환. */
export async function recordRendered(
  c: PoolClient,
  academyId: string,
  studentId: string,
  unitExecutionId: string,
): Promise<{ assignment: AssignmentRow | null; activated: boolean }> {
  const ctx = await c.query<{ block_execution_id: string; fallback_assignment_id: string | null }>(
    `SELECT be.id AS block_execution_id, be.fallback_assignment_id
       FROM unit_executions ue JOIN block_executions be ON be.id = ue.block_execution_id WHERE ue.id = $1`,
    [unitExecutionId],
  );
  const row = ctx.rows[0];
  if (!row) throw errors.notFound('문제를 찾을 수 없습니다.');
  const source = row.fallback_assignment_id ? 'FALLBACK' : 'PLAN';
  await c.query(
    `INSERT INTO problem_exposures (academy_id, student_id, stable_problem_id, source, unit_execution_id)
     SELECT $1, $2, ps.stable_problem_id, $4, $3
       FROM unit_executions ue
       JOIN unit_problems up ON up.unit_id = ue.block_unit_id
       JOIN problem_sources ps ON ps.id = up.problem_source_id
      WHERE ue.id = $3
     ON CONFLICT (student_id, stable_problem_id) DO NOTHING`,
    [academyId, studentId, unitExecutionId, source],
  );
  if (!row.fallback_assignment_id) return { assignment: null, activated: false };
  const a = await loadAssignment(c, row.fallback_assignment_id, true);
  if (!a) return { assignment: null, activated: false };
  if (a.status !== 'RESERVED') return { assignment: a, activated: false };
  await c.query(
    `UPDATE fallback_assignments SET status = 'ACTIVE', rendered_at = COALESCE(rendered_at, now()), started_at = COALESCE(started_at, now()), revision = revision + 1 WHERE id = $1`,
    [a.id],
  );
  await c.query(
    `UPDATE problem_reservations SET released_at = now(), release_reason = 'EXPOSED' WHERE fallback_assignment_id = $1 AND released_at IS NULL`,
    [a.id],
  );
  return { assignment: (await loadAssignment(c, a.id))!, activated: true };
}

export async function markExposure(
  c: PoolClient,
  studentId: string,
  unitExecutionId: string,
  phase: 'started' | 'completed',
): Promise<void> {
  // 획·완료는 표시됐음을 뜻하므로 표시 확인(rendered)이 오지 않았어도 노출 행을 만든다
  const col = phase === 'started' ? 'first_started_at' : 'first_completed_at';
  await c.query(
    `INSERT INTO problem_exposures (academy_id, student_id, stable_problem_id, source, unit_execution_id, ${col})
     SELECT ue.academy_id, $1, ps.stable_problem_id, CASE WHEN be.fallback_assignment_id IS NULL THEN 'PLAN' ELSE 'FALLBACK' END, ue.id, now()
       FROM unit_executions ue
       JOIN block_executions be ON be.id = ue.block_execution_id
       JOIN unit_problems up ON up.unit_id = ue.block_unit_id
       JOIN problem_sources ps ON ps.id = up.problem_source_id
      WHERE ue.id = $2
     ON CONFLICT (student_id, stable_problem_id) DO UPDATE SET ${col} = COALESCE(problem_exposures.${col}, now())`,
    [studentId, unitExecutionId],
  );
}

/** 대체 수행의 블록이 끝났다 → 배정 COMPLETED. 대체 수행이 아니면 null. */
export async function completeIfFallback(
  c: PoolClient,
  academyId: string,
  blockExecutionId: string,
): Promise<AssignmentRow | null> {
  const a = await assignmentOfBlockExecution(c, blockExecutionId);
  if (!a) return null;
  if (a.status === 'RESERVED' || a.status === 'ACTIVE') {
    await c.query(
      `UPDATE fallback_assignments SET status = 'COMPLETED', completed_at = COALESCE(completed_at, now()), revision = revision + 1 WHERE id = $1`,
      [a.id],
    );
    await c.query(
      `UPDATE problem_reservations SET released_at = now(), release_reason = 'EXPOSED' WHERE fallback_assignment_id = $1 AND released_at IS NULL`,
      [a.id],
    );
    await learningEvent(c, {
      academyId,
      sessionId: a.session_id,
      studentId: a.student_id,
      actorKind: 'STUDENT',
      actorId: a.student_id,
      type: 'fallback.completed',
      payload: { assignmentId: a.id, kind: a.kind },
    });
  }
  return (await loadAssignment(c, a.id))!;
}

/**
 * 복귀 명령 (02 §7 재개입). 아직 표시되지 않은 예약(RESERVED)은 학생 작업이 없으므로 바로 취소한다.
 * 이미 명령이 나가 있으면 같은 commandId를 돌려준다 (06 §5-4).
 */
export async function requestReturn(
  c: PoolClient,
  academyId: string,
  a: AssignmentRow,
  membershipId: string | null,
): Promise<{ commandId: string | null; canceled: boolean; changed: boolean }> {
  if (a.status === 'RESERVED') {
    await cancelAssignment(c, academyId, a, membershipId, 'return-before-render');
    return { commandId: null, canceled: true, changed: true };
  }
  if (a.status !== 'ACTIVE') return { commandId: null, canceled: false, changed: false };
  if (a.return_command_id && !a.return_applied_at)
    return { commandId: a.return_command_id, canceled: false, changed: false };
  const r = await c.query<{ return_command_id: string }>(
    `UPDATE fallback_assignments SET return_command_id = gen_random_uuid(), return_requested_at = now(), return_applied_at = NULL, revision = revision + 1
      WHERE id = $1 RETURNING return_command_id`,
    [a.id],
  );
  await learningEvent(c, {
    academyId,
    sessionId: a.session_id,
    studentId: a.student_id,
    actorKind: membershipId ? 'MEMBER' : 'SYSTEM',
    actorId: membershipId,
    type: 'fallback.return_requested',
    payload: { assignmentId: a.id, commandId: r.rows[0]!.return_command_id },
  });
  return { commandId: r.rows[0]!.return_command_id, canceled: false, changed: true };
}

/** 학생 기기가 복귀를 적용했다. 미완료면 PAUSED(이어 풀기 가능), 완료였으면 RETURNED. 같은 명령은 한 번만. */
export async function applyReturn(
  c: PoolClient,
  academyId: string,
  studentId: string,
  assignmentId: string,
  commandId: string,
): Promise<AssignmentRow> {
  const a = await loadAssignment(c, assignmentId, true);
  if (!a || a.student_id !== studentId) throw errors.notFound('대체학습을 찾을 수 없습니다.');
  if (a.return_command_id !== commandId)
    throw new AppError(
      'INVALID_TRANSITION',
      '복귀 명령이 맞지 않습니다. 화면을 다시 불러와 주세요.',
    );
  if (a.return_applied_at) return a; // 이미 적용
  const done = await c.query(
    `SELECT 1 FROM unit_executions ue WHERE ue.block_execution_id = $1 AND ue.status <> 'COMPLETED' LIMIT 1`,
    [a.block_execution_id],
  );
  const next: FallbackAssignmentStatus = done.rowCount ? 'PAUSED' : 'RETURNED';
  await c.query(
    `UPDATE fallback_assignments SET status = $2, return_applied_at = now(),
            paused_at = CASE WHEN $2 = 'PAUSED' THEN now() ELSE paused_at END,
            returned_at = now(), revision = revision + 1
      WHERE id = $1`,
    [a.id, next],
  );
  await learningEvent(c, {
    academyId,
    sessionId: a.session_id,
    studentId,
    actorKind: 'STUDENT',
    actorId: studentId,
    type: 'fallback.returned',
    payload: { assignmentId: a.id, commandId, status: next },
  });
  return (await loadAssignment(c, a.id))!;
}

export async function cancelAssignment(
  c: PoolClient,
  academyId: string,
  a: AssignmentRow,
  membershipId: string | null,
  reason: string,
): Promise<AssignmentRow> {
  if (a.status !== 'RESERVED' && a.status !== 'ACTIVE')
    throw new AppError('INVALID_TRANSITION', '진행 중인 대체학습만 취소할 수 있습니다.');
  await c.query(
    `UPDATE fallback_assignments SET status = 'CANCELED', canceled_at = now(), revision = revision + 1 WHERE id = $1`,
    [a.id],
  );
  // 표시되지 않은 예약은 풀어 준다. 이미 표시된 노출 이력은 지우지 않는다 (05 §4)
  await c.query(
    `UPDATE problem_reservations SET released_at = now(), release_reason = 'CANCELED' WHERE fallback_assignment_id = $1 AND released_at IS NULL`,
    [a.id],
  );
  await learningEvent(c, {
    academyId,
    sessionId: a.session_id,
    studentId: a.student_id,
    actorKind: membershipId ? 'MEMBER' : 'SYSTEM',
    actorId: membershipId,
    type: 'fallback.canceled',
    payload: { assignmentId: a.id, reason },
  });
  return (await loadAssignment(c, a.id))!;
}

/**
 * 자동 배정 조건 (02 §7 트리거): autoFallback 켜짐, 진행 중 배정 없음, 학생의 활성 요청(OPEN/ACKNOWLEDGED)이
 * 현재 계획 단위·블록을 가리키며(독립 진행이 막힘), 강사가 지금 이 학생을 지도 중이 아님.
 * 조건이 안 맞거나 후보가 없으면 null. 후보 소진은 정책에 기록된다.
 */
export async function maybeAutoFallback(
  c: PoolClient,
  input: {
    academyId: string;
    sessionId: string;
    sessionStudentId: string;
    studentId: string;
    origin: OriginPointer;
  },
): Promise<AssignmentRow | null> {
  const policy = await loadPolicyBySessionStudent(c, input.sessionStudentId);
  if (!policy || !policy.auto_enabled || policy.trigger !== 'ON_HELP_WAIT') return null;
  if (await loadActiveAssignment(c, input.sessionStudentId)) return null;
  if (!input.origin.blockExecutionId) return null;
  const req = await c.query<{ id: string }>(
    `SELECT id FROM help_requests
      WHERE student_id = $1 AND status IN ('OPEN', 'ACKNOWLEDGED')
        AND (unit_execution_id = $2 OR ($2::uuid IS NULL AND block_execution_id = $3))
      ORDER BY requested_at LIMIT 1`,
    [input.studentId, input.origin.unitExecutionId, input.origin.blockExecutionId],
  );
  if (!req.rows[0]) return null;
  const serving = await c.query(
    `SELECT 1 FROM teaching_interventions WHERE student_id = $1 AND ended_at IS NULL LIMIT 1`,
    [input.studentId],
  );
  if (serving.rowCount) return null;
  try {
    return await assignNew(c, {
      academyId: input.academyId,
      sessionStudentId: input.sessionStudentId,
      studentId: input.studentId,
      sessionId: input.sessionId,
      by: 'SYSTEM',
      membershipId: null,
      originHelpRequestId: req.rows[0].id,
      origin: input.origin,
    });
  } catch (e) {
    if (e instanceof NoEligibleFallback) return null;
    throw e;
  }
}

/** 라이브 카드용 요약 */
export async function liveFallback(
  c: PoolClient,
  sessionStudentId: string,
  studentId: string,
  now = Date.now(),
): Promise<LiveFallbackDto> {
  const rows = await listAssignments(c, sessionStudentId);
  const policy = await loadPolicyBySessionStudent(c, sessionStudentId);
  let eligible = 0;
  if (policy) {
    for (const cand of await listCandidates(c, policy.id)) {
      if (!cand.teacher_verified_prior_learning || cand.version_status !== 'PUBLISHED') continue;
      eligible += (await eligibleUnits(c, studentId, sessionStudentId, cand)).length;
    }
  }
  const dtos = rows.map((r) => assignmentDto(r, now));
  // 이미 이어 풀기로 재개된 중단 배정은 목록에서 뺀다
  const resumed = new Set(rows.map((r) => r.resumes_assignment_id).filter(Boolean));
  return {
    active: dtos.find((d) => d.status === 'RESERVED' || d.status === 'ACTIVE') ?? null,
    paused: dtos.filter((d) => d.status === 'PAUSED' && !resumed.has(d.id)),
    autoEnabled: policy?.auto_enabled ?? false,
    eligibleUnits: eligible,
    exhaustedAt: policy?.exhausted_at?.toISOString() ?? null,
    completedCount: dtos.filter((d) => d.status === 'COMPLETED' || d.status === 'RETURNED').length,
    totalSeconds: dtos.filter((d) => d.startedAt).reduce((s, d) => s + d.elapsedSeconds, 0),
  };
}
