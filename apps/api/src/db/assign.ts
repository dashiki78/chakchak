/**
 * 블록 버전을 수업의 학생에게 배정한다 (plan_block → block_execution → unit_execution → attempt 1 + 필기 문서).
 * M1~M2에서는 계획 편집 UI 없이 시드·테스트가 이 함수로 배정한다(ADR-001). M3의 계획 게시가 같은 구조를 만든다.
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
    `INSERT INTO student_plans (academy_id, session_student_id) VALUES ($1, $2)
     ON CONFLICT (session_student_id) DO UPDATE SET updated_at = now() RETURNING id`,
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
  return { sessionStudentId, planId, planBlockId, blockExecutionId, unitExecutionIds };
}
