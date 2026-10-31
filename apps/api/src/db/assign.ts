/**
 * 계획 블록 → 수행 인스턴스 생성/정리.
 *  - createBlockExecution: plan_block 하나에 block_execution → unit_execution(단위마다) → attempt 1 + 필기 문서.
 *    M3 계획 게시와 게시 후 항목 추가가 이 함수를 쓴다.
 *  - deleteNotStartedExecution: 아직 아무 획도 없는 NOT_STARTED 수행을 지운다 (게시 후 미시작 항목 제거).
 *  - assignBlockVersion: 시드·테스트용 지름길. 계획에 블록을 붙이고 바로 게시 상태로 만든다.
 * 호출자가 적절한 DB 컨텍스트(마이그레이터 또는 학원 트랜잭션)를 준비한다.
 */
import { createAttempt, type Queryable } from './attempts.js';

export interface AssignResult {
  sessionStudentId: string;
  planId: string;
  planBlockId: string;
  blockExecutionId: string;
  unitExecutionIds: string[];
}

export async function createBlockExecution(
  db: Queryable,
  input: {
    academyId: string;
    sessionStudentId: string;
    studentId: string;
    planBlockId: string;
    blockVersionId: string;
  },
): Promise<{ blockExecutionId: string; unitExecutionIds: string[] }> {
  const { academyId, sessionStudentId, studentId, planBlockId, blockVersionId } = input;
  const be = await db.query<{ id: string }>(
    `INSERT INTO block_executions (academy_id, session_student_id, plan_block_id, block_version_id)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [academyId, sessionStudentId, planBlockId, blockVersionId],
  );
  const blockExecutionId = be.rows[0]!.id;
  const units = await db.query<{
    id: string;
    logical_width: number;
    logical_height: number;
    background_asset_id: string | null;
  }>(
    `SELECT id, logical_width, logical_height, background_asset_id FROM block_units WHERE block_version_id = $1 ORDER BY ordinal`,
    [blockVersionId],
  );
  const unitExecutionIds: string[] = [];
  for (const u of units.rows) {
    const ue = await db.query<{ id: string }>(
      `INSERT INTO unit_executions (academy_id, block_execution_id, block_unit_id) VALUES ($1, $2, $3) RETURNING id`,
      [academyId, blockExecutionId, u.id],
    );
    await createAttempt(db, {
      academyId,
      unitExecutionId: ue.rows[0]!.id,
      studentId,
      attemptNo: 1,
      logicalWidth: u.logical_width,
      logicalHeight: u.logical_height,
      backgroundAssetId: u.background_asset_id,
    });
    unitExecutionIds.push(ue.rows[0]!.id);
  }
  return { blockExecutionId, unitExecutionIds };
}

/**
 * 대체학습 수행 (M5): 배정 하나에 블록 수행 하나(plan_block 없음, fallback_assignment_id) + 단위 수행 하나 + 시도 1.
 * 계획 수행과 같은 구조라 필기·채점·도움 요청 흐름을 그대로 쓴다.
 */
export async function createFallbackExecution(
  db: Queryable,
  input: {
    academyId: string;
    sessionStudentId: string;
    studentId: string;
    assignmentId: string;
    blockVersionId: string;
    unitId: string;
  },
): Promise<{ blockExecutionId: string; unitExecutionId: string }> {
  const be = await db.query<{ id: string }>(
    `INSERT INTO block_executions (academy_id, session_student_id, fallback_assignment_id, block_version_id)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [input.academyId, input.sessionStudentId, input.assignmentId, input.blockVersionId],
  );
  const blockExecutionId = be.rows[0]!.id;
  const u = await db.query<{
    id: string;
    logical_width: number;
    logical_height: number;
    background_asset_id: string | null;
  }>(
    `SELECT id, logical_width, logical_height, background_asset_id FROM block_units WHERE id = $1 AND block_version_id = $2`,
    [input.unitId, input.blockVersionId],
  );
  const unit = u.rows[0];
  if (!unit) throw new Error('단위가 블록 버전과 맞지 않습니다.');
  const ue = await db.query<{ id: string }>(
    `INSERT INTO unit_executions (academy_id, block_execution_id, block_unit_id) VALUES ($1, $2, $3) RETURNING id`,
    [input.academyId, blockExecutionId, unit.id],
  );
  await createAttempt(db, {
    academyId: input.academyId,
    unitExecutionId: ue.rows[0]!.id,
    studentId: input.studentId,
    attemptNo: 1,
    logicalWidth: unit.logical_width,
    logicalHeight: unit.logical_height,
    backgroundAssetId: unit.background_asset_id,
  });
  return { blockExecutionId, unitExecutionId: ue.rows[0]!.id };
}

export class ExecutionNotRemovable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExecutionNotRemovable';
  }
}

/**
 * NOT_STARTED이고 어떤 단위에도 획이 없는 수행만 지운다. 학생 자료가 하나라도 있으면 거부한다.
 * 삭제 대상: attempts·ink 문서(레이어 포함)·unit_executions·block_execution.
 */
export async function deleteNotStartedExecution(
  db: Queryable,
  blockExecutionId: string,
): Promise<void> {
  const st = await db.query<{ status: string }>(
    `SELECT status FROM block_executions WHERE id = $1 FOR UPDATE`,
    [blockExecutionId],
  );
  if (!st.rows[0]) return;
  if (st.rows[0].status !== 'NOT_STARTED')
    throw new ExecutionNotRemovable('이미 시작한 항목은 제거할 수 없습니다.');
  const dirty = await db.query(
    `SELECT 1 FROM unit_executions ue
       LEFT JOIN attempts a ON a.unit_execution_id = ue.id
       LEFT JOIN ink_documents d ON d.id = a.ink_document_id
      WHERE ue.block_execution_id = $1
        AND (ue.status <> 'READY' OR a.self_result IS NOT NULL OR COALESCE(d.latest_seq, 0) > 0)
      LIMIT 1`,
    [blockExecutionId],
  );
  if (dirty.rowCount)
    throw new ExecutionNotRemovable('학생 필기나 채점 기록이 있는 항목은 제거할 수 없습니다.');
  const docs = await db.query<{ id: string }>(
    `SELECT d.id FROM attempts a JOIN unit_executions ue ON ue.id = a.unit_execution_id
       JOIN ink_documents d ON d.id = a.ink_document_id
      WHERE ue.block_execution_id = $1`,
    [blockExecutionId],
  );
  const docIds = docs.rows.map((r) => r.id);
  await db.query(
    `UPDATE unit_executions SET current_attempt_id = NULL WHERE block_execution_id = $1`,
    [blockExecutionId],
  );
  await db.query(
    `DELETE FROM attempts WHERE unit_execution_id IN (SELECT id FROM unit_executions WHERE block_execution_id = $1)`,
    [blockExecutionId],
  );
  await db.query(`DELETE FROM unit_executions WHERE block_execution_id = $1`, [blockExecutionId]);
  await db.query(`DELETE FROM block_executions WHERE id = $1`, [blockExecutionId]);
  if (docIds.length) {
    await db.query(`DELETE FROM ink_layers WHERE document_id = ANY($1::uuid[])`, [docIds]);
    await db.query(`DELETE FROM ink_documents WHERE id = ANY($1::uuid[])`, [docIds]);
  }
}

/**
 * 시드·테스트용: 게시된 블록 버전을 수업의 학생에게 바로 배정한다 (plan_block + 수행 생성, 계획은 게시 상태).
 * 운영에서는 계획 편집 화면과 /plans API(M3)가 같은 구조를 만든다.
 */
export async function assignBlockVersion(
  db: Queryable,
  input: {
    academyId: string;
    sessionId: string;
    studentId: string;
    blockVersionId: string;
    policy?: {
      progression?: 'SELF_PROCEED' | 'TEACHER_CHECK';
      wrong?: 'ALLOW_REVISE' | 'WAIT_TEACHER';
      teacherCheck?: 'NONE' | 'ON_WRONG' | 'ALWAYS';
    };
  },
): Promise<AssignResult> {
  const { academyId, sessionId, studentId, blockVersionId } = input;
  const bv = await db.query<{ status: string }>(
    `SELECT status FROM block_versions WHERE id = $1 AND academy_id = $2`,
    [blockVersionId, academyId],
  );
  if (!bv.rows[0]) throw new Error('블록 버전을 찾을 수 없습니다.');
  if (bv.rows[0].status !== 'PUBLISHED') throw new Error('게시된 블록 버전만 배정할 수 있습니다.');

  const ss = await db.query<{ id: string }>(
    `INSERT INTO session_students (academy_id, session_id, student_id) VALUES ($1, $2, $3)
     ON CONFLICT (session_id, student_id) DO UPDATE SET updated_at = now() RETURNING id`,
    [academyId, sessionId, studentId],
  );
  const sessionStudentId = ss.rows[0]!.id;
  const plan = await db.query<{ id: string }>(
    `INSERT INTO student_plans (academy_id, session_student_id, status, published_at)
     VALUES ($1, $2, 'PUBLISHED', now())
     ON CONFLICT (session_student_id) DO UPDATE
       SET status = 'PUBLISHED', published_at = COALESCE(student_plans.published_at, now()), revision = student_plans.revision + 1
     RETURNING id`,
    [academyId, sessionStudentId],
  );
  const planId = plan.rows[0]!.id;
  const pb = await db.query<{ id: string }>(
    `INSERT INTO plan_blocks (academy_id, plan_id, ordinal, block_version_id, progression_policy, wrong_policy, teacher_check_rule)
     VALUES ($1, $2, (SELECT COALESCE(max(ordinal) + 1, 0) FROM plan_blocks WHERE plan_id = $2), $3, $4, $5, $6) RETURNING id`,
    [
      academyId,
      planId,
      blockVersionId,
      input.policy?.progression ?? 'SELF_PROCEED',
      input.policy?.wrong ?? 'ALLOW_REVISE',
      input.policy?.teacherCheck ?? 'NONE',
    ],
  );
  const planBlockId = pb.rows[0]!.id;
  const ex = await createBlockExecution(db, {
    academyId,
    sessionStudentId,
    studentId,
    planBlockId,
    blockVersionId,
  });
  return { sessionStudentId, planId, planBlockId, ...ex };
}
