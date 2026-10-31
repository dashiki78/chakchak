import type { FastifyInstance } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import {
  CopyPlanRequest,
  PublishPlanRequest,
  UpdatePlanRequest,
  type BlockExecutionStatus,
  type BlockKind,
  type BlockVersionStatus,
  type PastPlanDto,
  type PlanBlockDto,
  type PlanStatus,
  type StudentPlanDto,
  type UnitPolicyDto,
} from '@chakchak/contracts';
import { requireMember } from '../auth/plugin.js';
import { tenantOf, type MemberPrincipal } from '../auth/principal.js';
import {
  createBlockExecution,
  deleteNotStartedExecution,
  ExecutionNotRemovable,
} from '../db/assign.js';
import { withTenantTx } from '../db/tenant.js';
import { AppError, errors } from '../errors.js';
import { audit } from '../lib/audit.js';
import { learningEvent } from '../lib/events.js';
import { idempotencyKeyOf, runIdempotent } from '../lib/idempotency.js';
import { assertSessionAccess } from './sessions.js';
import { policyDto } from '../fallback/service.js';

const idParam = z.object({ id: z.uuid() });

function scope(p: MemberPrincipal) {
  return { academyId: p.academyId, actorKind: 'MEMBER' as const, actorId: p.membershipId };
}

// ---------------------------------------------------------------------------
// 조회
// ---------------------------------------------------------------------------

interface PlanRow {
  id: string;
  session_student_id: string;
  session_id: string;
  session_status: 'SCHEDULED' | 'LIVE' | 'ENDED';
  duration_minutes: number;
  class_id: string;
  teacher_membership_id: string;
  student_id: string;
  student_name: string;
  status: PlanStatus;
  revision: string;
  published_at: Date | null;
  feedback_manual: string | null;
  required_goal: string | null;
  optional_goal: string | null;
}

interface PlanBlockRow {
  id: string;
  ordinal: number;
  block_version_id: string;
  template_id: string;
  kind: BlockKind;
  title: string;
  version: number;
  version_status: BlockVersionStatus;
  unit_count: string;
  thumbnail_asset_id: string | null;
  estimated_minutes: number | null;
  progression_policy: UnitPolicyDto['progression'];
  wrong_policy: UnitPolicyDto['wrong'];
  teacher_check_rule: UnitPolicyDto['teacherCheck'];
  execution_id: string | null;
  execution_status: BlockExecutionStatus | null;
  execution_revision: string | null;
  started_at: Date | null;
  completed_at: Date | null;
  units_total: string | null;
  units_completed: string | null;
  newer_published_version_id: string | null;
}

export async function loadPlanRow(
  c: PoolClient,
  p: MemberPrincipal,
  planId: string,
  lock = false,
): Promise<PlanRow> {
  const r = await c.query<PlanRow>(
    `SELECT sp.id, sp.session_student_id, ss.session_id, ls.status AS session_status, ls.duration_minutes,
            ls.class_id, ls.teacher_membership_id, ss.student_id, s.display_name AS student_name,
            sp.status, sp.revision, sp.published_at, sp.feedback_manual, sp.required_goal, sp.optional_goal
       FROM student_plans sp
       JOIN session_students ss ON ss.id = sp.session_student_id
       JOIN lesson_sessions ls ON ls.id = ss.session_id
       JOIN students s ON s.id = ss.student_id
      WHERE sp.id = $1${lock ? ' FOR UPDATE OF sp' : ''}`,
    [planId],
  );
  const row = r.rows[0];
  if (!row) throw errors.notFound('수업계획을 찾을 수 없습니다.');
  await assertSessionAccess(c, p, row);
  return row;
}

async function loadBlockRows(c: PoolClient, planId: string): Promise<PlanBlockRow[]> {
  const r = await c.query<PlanBlockRow>(
    `SELECT pb.id, pb.ordinal, pb.block_version_id, bv.template_id, bt.kind, bv.title_snapshot AS title, bv.version,
            bv.status AS version_status,
            (SELECT count(*) FROM block_units u WHERE u.block_version_id = bv.id) AS unit_count,
            (SELECT u.background_asset_id FROM block_units u WHERE u.block_version_id = bv.id ORDER BY u.ordinal LIMIT 1) AS thumbnail_asset_id,
            pb.estimated_minutes, pb.progression_policy, pb.wrong_policy, pb.teacher_check_rule,
            be.id AS execution_id, be.status AS execution_status, be.revision AS execution_revision, be.started_at, be.completed_at,
            (SELECT count(*) FROM unit_executions ue WHERE ue.block_execution_id = be.id) AS units_total,
            (SELECT count(*) FROM unit_executions ue WHERE ue.block_execution_id = be.id AND ue.status = 'COMPLETED') AS units_completed,
            (SELECT nv.id FROM block_versions nv WHERE nv.template_id = bv.template_id AND nv.status = 'PUBLISHED'
                AND nv.version > bv.version ORDER BY nv.version DESC LIMIT 1) AS newer_published_version_id
       FROM plan_blocks pb
       JOIN block_versions bv ON bv.id = pb.block_version_id
       JOIN block_templates bt ON bt.id = bv.template_id
       LEFT JOIN block_executions be ON be.plan_block_id = pb.id
      WHERE pb.plan_id = $1
      ORDER BY pb.ordinal`,
    [planId],
  );
  return r.rows;
}

/** 잠긴 앞부분 길이: 마지막으로 시작·완료·이월된 항목까지 (06 §5-5). 그 뒤만 바꿀 수 있다. */
function lockedPrefix(rows: PlanBlockRow[]): number {
  let n = 0;
  rows.forEach((r, i) => {
    if (r.execution_status && r.execution_status !== 'NOT_STARTED') n = i + 1;
  });
  return n;
}

function toBlockDto(r: PlanBlockRow, locked: boolean): PlanBlockDto {
  return {
    id: r.id,
    ordinal: r.ordinal,
    blockVersionId: r.block_version_id,
    templateId: r.template_id,
    kind: r.kind,
    title: r.title,
    version: r.version,
    versionStatus: r.version_status,
    unitCount: Number(r.unit_count),
    thumbnailAssetId: r.thumbnail_asset_id,
    estimatedMinutes: r.estimated_minutes,
    policy: {
      progression: r.progression_policy,
      wrong: r.wrong_policy,
      teacherCheck: r.teacher_check_rule,
    },
    execution:
      r.execution_id && r.execution_status
        ? {
            id: r.execution_id,
            status: r.execution_status,
            revision: Number(r.execution_revision ?? 0),
            startedAt: r.started_at?.toISOString() ?? null,
            completedAt: r.completed_at?.toISOString() ?? null,
            unitsTotal: Number(r.units_total ?? 0),
            unitsCompleted: Number(r.units_completed ?? 0),
          }
        : null,
    locked,
    newerPublishedVersionId: r.newer_published_version_id,
  };
}

export async function loadPlan(
  c: PoolClient,
  p: MemberPrincipal,
  planId: string,
): Promise<StudentPlanDto> {
  const row = await loadPlanRow(c, p, planId);
  const rows = await loadBlockRows(c, planId);
  const locked = lockedPrefix(rows);
  const blocks = rows.map((r, i) => toBlockDto(r, i < locked));
  return {
    id: row.id,
    sessionId: row.session_id,
    sessionStudentId: row.session_student_id,
    studentId: row.student_id,
    studentName: row.student_name,
    status: row.status,
    revision: Number(row.revision),
    publishedAt: row.published_at?.toISOString() ?? null,
    feedbackManual: row.feedback_manual,
    requiredGoal: row.required_goal,
    optionalGoal: row.optional_goal,
    blocks,
    totalEstimatedMinutes: blocks.reduce((s, b) => s + (b.estimatedMinutes ?? 0), 0),
    sessionDurationMinutes: row.duration_minutes,
    fallback: await policyDto(c, planId, row.student_id, row.session_student_id),
  };
}

function assertRevision(row: PlanRow, expected: number) {
  if (Number(row.revision) !== expected) {
    throw new AppError(
      'REVISION_CONFLICT',
      '다른 곳에서 먼저 수정되었습니다. 다시 불러와 주세요.',
      {
        details: { currentRevision: Number(row.revision) },
      },
    );
  }
}

async function loadVersions(c: PoolClient, ids: string[]) {
  const r = await c.query<{ id: string; status: BlockVersionStatus; title: string }>(
    `SELECT id, status, title_snapshot AS title FROM block_versions WHERE id = ANY($1::uuid[])`,
    [ids],
  );
  return new Map(r.rows.map((v) => [v.id, v]));
}

// ---------------------------------------------------------------------------
// 라우트
// ---------------------------------------------------------------------------

export async function planRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/v1/plans/:id', async (req) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = idParam.parse(req.params);
    return withTenantTx(app.pool, tenantOf(p), (c) => loadPlan(c, p, id));
  });

  /**
   * 계획 저장 (06 §2 PUT /plans/:id). blocks는 최종 순서 전체.
   *  - 초안: 자유롭게 추가·제거·재정렬 (PLAN-01). 초안 블록 버전도 넣을 수 있다 (게시 때 검사).
   *  - 게시됨: 이미 시작한 항목까지는 ID·순서·블록이 그대로여야 한다. 뒤의 미시작 항목만 바꿀 수 있고,
   *    새 항목은 즉시 수행 인스턴스를 만들고 제거 항목은 획이 없을 때만 지운다.
   */
  app.put('/api/v1/plans/:id', async (req) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = idParam.parse(req.params);
    const body = UpdatePlanRequest.parse(req.body);
    return withTenantTx(app.pool, tenantOf(p), async (c) => {
      const plan = await loadPlanRow(c, p, id, true);
      assertRevision(plan, body.expectedRevision);
      if (plan.session_status === 'ENDED')
        throw new AppError('INVALID_TRANSITION', '끝난 수업의 계획은 바꿀 수 없습니다.');

      const existing = await loadBlockRows(c, id);
      const locked = plan.status === 'PUBLISHED' ? lockedPrefix(existing) : 0;
      const published = plan.status === 'PUBLISHED';

      // 1) 입력 ID 검증: 중복 없음, 이 계획의 항목만
      const ids = body.blocks.map((b) => b.id).filter((x): x is string => !!x);
      if (new Set(ids).size !== ids.length)
        throw errors.validation({ ids }, '같은 항목이 두 번 들어 있습니다.');
      const byId = new Map(existing.map((r) => [r.id, r]));
      for (const bid of ids)
        if (!byId.has(bid)) throw errors.notFound('계획 항목을 찾을 수 없습니다.');

      // 2) 잠긴 앞부분은 그대로여야 한다
      for (let i = 0; i < locked; i++) {
        const want = existing[i]!;
        const got = body.blocks[i];
        if (!got || got.id !== want.id || got.blockVersionId !== want.block_version_id) {
          throw new AppError(
            'INVALID_TRANSITION',
            '이미 시작한 항목은 순서를 바꾸거나 제거·교체할 수 없습니다. 그 뒤에만 항목을 추가하세요.',
            {
              details: {
                lockedCount: locked,
                lockedIds: existing.slice(0, locked).map((r) => r.id),
              },
            },
          );
        }
      }

      // 3) 블록 버전 검증 (RLS로 타 학원은 보이지 않는다 → NOT_FOUND)
      const versionIds = [...new Set(body.blocks.map((b) => b.blockVersionId))];
      const versions = await loadVersions(c, versionIds);
      for (const vid of versionIds)
        if (!versions.has(vid)) throw errors.notFound('블록을 찾을 수 없습니다.');
      if (published) {
        const drafts = body.blocks
          .slice(locked)
          .filter((b) => versions.get(b.blockVersionId)!.status !== 'PUBLISHED');
        if (drafts.length)
          throw new AppError(
            'INVALID_TRANSITION',
            '게시된 계획에는 게시된 블록만 넣을 수 있습니다.',
            { details: { unpublishedBlockVersionIds: drafts.map((b) => b.blockVersionId) } },
          );
      }

      // 4) 제거: 입력에 없는 기존 항목 (잠긴 것은 위에서 보장됨)
      const keep = new Set(ids);
      for (const r of existing) {
        if (keep.has(r.id)) continue;
        if (r.execution_id) {
          try {
            await deleteNotStartedExecution(c, r.execution_id);
          } catch (e) {
            if (e instanceof ExecutionNotRemovable)
              throw new AppError('INVALID_TRANSITION', e.message, {
                details: { planBlockId: r.id },
              });
            throw e;
          }
        }
        await c.query(`DELETE FROM plan_blocks WHERE id = $1`, [r.id]);
      }

      // 5) 순서 재배치는 트랜잭션 끝에서 검사 (unique(plan_id, ordinal) deferrable)
      await c.query('SET CONSTRAINTS ALL DEFERRED');
      const finalIds: string[] = [];
      for (let i = 0; i < body.blocks.length; i++) {
        const b = body.blocks[i]!;
        const minutes = b.estimatedMinutes ?? null;
        if (b.id) {
          const cur = byId.get(b.id)!;
          const isLocked = i < locked;
          const versionChanged = cur.block_version_id !== b.blockVersionId;
          await c.query(
            `UPDATE plan_blocks SET ordinal = $2, block_version_id = $3, estimated_minutes = $4,
                    progression_policy = $5, wrong_policy = $6, teacher_check_rule = $7
              WHERE id = $1`,
            [
              b.id,
              i,
              isLocked ? cur.block_version_id : b.blockVersionId,
              minutes,
              b.policy.progression,
              b.policy.wrong,
              b.policy.teacherCheck,
            ],
          );
          if (!isLocked && versionChanged && published && cur.execution_id) {
            // 블록 교체: 미시작 수행을 지우고 새 블록으로 다시 만든다
            try {
              await deleteNotStartedExecution(c, cur.execution_id);
            } catch (e) {
              if (e instanceof ExecutionNotRemovable)
                throw new AppError('INVALID_TRANSITION', e.message, {
                  details: { planBlockId: b.id },
                });
              throw e;
            }
            await createBlockExecution(c, {
              academyId: p.academyId,
              sessionStudentId: plan.session_student_id,
              studentId: plan.student_id,
              planBlockId: b.id,
              blockVersionId: b.blockVersionId,
            });
          }
          finalIds.push(b.id);
        } else {
          const ins = await c.query<{ id: string }>(
            `INSERT INTO plan_blocks (academy_id, plan_id, ordinal, block_version_id, estimated_minutes, progression_policy, wrong_policy, teacher_check_rule)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
            [
              p.academyId,
              id,
              i,
              b.blockVersionId,
              minutes,
              b.policy.progression,
              b.policy.wrong,
              b.policy.teacherCheck,
            ],
          );
          const newId = ins.rows[0]!.id;
          if (published) {
            await createBlockExecution(c, {
              academyId: p.academyId,
              sessionStudentId: plan.session_student_id,
              studentId: plan.student_id,
              planBlockId: newId,
              blockVersionId: b.blockVersionId,
            });
          }
          finalIds.push(newId);
        }
      }

      // 6) 계획 필드. undefined는 유지, null은 비우기
      await c.query(
        `UPDATE student_plans
            SET feedback_manual = CASE WHEN $2 THEN $3 ELSE feedback_manual END,
                required_goal   = CASE WHEN $4 THEN $5 ELSE required_goal END,
                optional_goal   = CASE WHEN $6 THEN $7 ELSE optional_goal END,
                revision = revision + 1
          WHERE id = $1`,
        [
          id,
          body.feedbackManual !== undefined,
          body.feedbackManual ?? null,
          body.requiredGoal !== undefined,
          body.requiredGoal ?? null,
          body.optionalGoal !== undefined,
          body.optionalGoal ?? null,
        ],
      );
      await audit(c, {
        academyId: p.academyId,
        actorKind: 'MEMBER',
        actorId: p.membershipId,
        action: 'plan.update',
        targetType: 'student_plan',
        targetId: id,
        beforeRevision: Number(plan.revision),
        afterRevision: Number(plan.revision) + 1,
        payload: { blocks: finalIds.length, published, lockedCount: locked },
      });
      if (published) {
        await learningEvent(c, {
          academyId: p.academyId,
          sessionId: plan.session_id,
          studentId: plan.student_id,
          actorKind: 'MEMBER',
          actorId: p.membershipId,
          type: 'plan.updated_live',
          payload: { planId: id, blocks: finalIds.length },
        });
      }
      const out = await loadPlan(c, p, id);
      if (published)
        app.realtime.notifyActivity({
          sessionId: plan.session_id,
          studentId: plan.student_id,
          reason: 'plan',
        });
      return out;
    });
  });

  /**
   * 계획 게시 (06 §2 POST /plans/:id/publish): 블록 버전 고정·정답 누락 검사.
   * 모든 블록이 게시 상태여야 한다(게시된 블록은 정답 검사를 이미 통과했다). 항목마다 수행 인스턴스를 만든다.
   */
  app.post('/api/v1/plans/:id/publish', async (req, reply) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = idParam.parse(req.params);
    const body = PublishPlanRequest.parse(req.body);
    const key = idempotencyKeyOf(req);
    let notify: { sessionId: string; studentId: string } | null = null;
    const result = await withTenantTx(app.pool, tenantOf(p), (c) =>
      runIdempotent(c, scope(p), key, 'plan.publish', { id, ...body }, async () => {
        const plan = await loadPlanRow(c, p, id, true);
        if (plan.status === 'PUBLISHED')
          throw new AppError('INVALID_TRANSITION', '이미 게시된 계획입니다.');
        assertRevision(plan, body.expectedRevision);
        if (plan.session_status === 'ENDED')
          throw new AppError('INVALID_TRANSITION', '끝난 수업의 계획은 게시할 수 없습니다.');
        const rows = await loadBlockRows(c, id);
        if (rows.length === 0)
          throw new AppError('INVALID_TRANSITION', '블록이 하나도 없는 계획은 게시할 수 없습니다.');
        const unpublished = rows.filter((r) => r.version_status !== 'PUBLISHED');
        if (unpublished.length) {
          throw new AppError(
            'INVALID_TRANSITION',
            `게시되지 않은 블록이 있습니다: ${unpublished.map((r) => r.title).join(', ')}. 블록 보관함에서 먼저 게시해 주세요.`,
            {
              details: {
                unpublishedBlocks: unpublished.map((r) => ({
                  planBlockId: r.id,
                  blockVersionId: r.block_version_id,
                  title: r.title,
                })),
              },
            },
          );
        }
        for (const r of rows) {
          if (r.execution_id) continue; // 시드 등으로 이미 있는 수행은 유지
          await createBlockExecution(c, {
            academyId: p.academyId,
            sessionStudentId: plan.session_student_id,
            studentId: plan.student_id,
            planBlockId: r.id,
            blockVersionId: r.block_version_id,
          });
        }
        await c.query(
          `UPDATE student_plans SET status = 'PUBLISHED', published_at = now(), revision = revision + 1 WHERE id = $1`,
          [id],
        );
        await audit(c, {
          academyId: p.academyId,
          actorKind: 'MEMBER',
          actorId: p.membershipId,
          action: 'plan.publish',
          targetType: 'student_plan',
          targetId: id,
          beforeRevision: Number(plan.revision),
          afterRevision: Number(plan.revision) + 1,
          payload: { blocks: rows.length },
        });
        await learningEvent(c, {
          academyId: p.academyId,
          sessionId: plan.session_id,
          studentId: plan.student_id,
          actorKind: 'MEMBER',
          actorId: p.membershipId,
          type: 'plan.published',
          payload: { planId: id, blocks: rows.length },
        });
        notify = { sessionId: plan.session_id, studentId: plan.student_id };
        return { status: 200, body: await loadPlan(c, p, id) };
      }),
    );
    if (notify)
      app.realtime.notifyActivity({
        ...(notify as { sessionId: string; studentId: string }),
        reason: 'plan',
      });
    return reply.status(result.status).send(result.body);
  });

  /** 복사 후보: 같은 학생의 다른 수업 계획 (블록이 있는 것만, 최근순). */
  app.get('/api/v1/plans/:id/copy-candidates', async (req) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = idParam.parse(req.params);
    return withTenantTx(app.pool, tenantOf(p), async (c) => {
      const plan = await loadPlanRow(c, p, id);
      const r = await c.query<{
        plan_id: string;
        session_id: string;
        local_date: string;
        class_name: string;
        status: PlanStatus;
        titles: string[];
      }>(
        `SELECT sp.id AS plan_id, ls.id AS session_id, ls.local_date::text AS local_date, c.name AS class_name, sp.status,
                COALESCE((SELECT array_agg(bv.title_snapshot ORDER BY pb.ordinal)
                            FROM plan_blocks pb JOIN block_versions bv ON bv.id = pb.block_version_id
                           WHERE pb.plan_id = sp.id), '{}') AS titles
           FROM student_plans sp
           JOIN session_students ss ON ss.id = sp.session_student_id
           JOIN lesson_sessions ls ON ls.id = ss.session_id
           JOIN classes c ON c.id = ls.class_id
          WHERE ss.student_id = $1 AND sp.id <> $2
            AND EXISTS (SELECT 1 FROM plan_blocks pb WHERE pb.plan_id = sp.id)
          ORDER BY ls.local_date DESC, ls.starts_at DESC LIMIT 20`,
        [plan.student_id, id],
      );
      const candidates: PastPlanDto[] = r.rows.map((x) => ({
        planId: x.plan_id,
        sessionId: x.session_id,
        localDate: x.local_date,
        className: x.class_name,
        status: x.status,
        blockCount: x.titles.length,
        blockTitles: x.titles,
      }));
      return { candidates };
    });
  });

  /**
   * PLAN-02: 지난 계획 복사. 대상은 초안이어야 하고, 블록 목록(버전·정책·시간)과 목표만 복사한다.
   * 수행 기록·피드백·시도는 복사하지 않는다. 항목은 새 ID를 받는다.
   */
  app.post('/api/v1/plans/:id/copy', async (req, reply) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = idParam.parse(req.params);
    const body = CopyPlanRequest.parse(req.body);
    const key = idempotencyKeyOf(req);
    const result = await withTenantTx(app.pool, tenantOf(p), (c) =>
      runIdempotent(c, scope(p), key, 'plan.copy', { id, ...body }, async () => {
        const plan = await loadPlanRow(c, p, id, true);
        assertRevision(plan, body.expectedRevision);
        if (plan.status !== 'DRAFT')
          throw new AppError(
            'INVALID_TRANSITION',
            '게시된 계획에는 복사할 수 없습니다. 항목을 직접 추가하세요.',
          );
        if (body.fromPlanId === id)
          throw errors.validation({ fromPlanId: id }, '같은 계획을 복사할 수 없습니다.');
        const src = await loadPlanRow(c, p, body.fromPlanId);
        const srcBlocks = await loadBlockRows(c, body.fromPlanId);
        if (srcBlocks.length === 0)
          throw new AppError('INVALID_TRANSITION', '복사할 블록이 없는 계획입니다.');
        await c.query(`DELETE FROM plan_blocks WHERE plan_id = $1`, [id]);
        for (let i = 0; i < srcBlocks.length; i++) {
          const b = srcBlocks[i]!;
          await c.query(
            `INSERT INTO plan_blocks (academy_id, plan_id, ordinal, block_version_id, estimated_minutes, progression_policy, wrong_policy, teacher_check_rule)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              p.academyId,
              id,
              i,
              b.block_version_id,
              b.estimated_minutes,
              b.progression_policy,
              b.wrong_policy,
              b.teacher_check_rule,
            ],
          );
        }
        await c.query(
          `UPDATE student_plans
              SET required_goal = COALESCE(required_goal, $2), optional_goal = COALESCE(optional_goal, $3), revision = revision + 1
            WHERE id = $1`,
          [id, src.required_goal, src.optional_goal],
        );
        await audit(c, {
          academyId: p.academyId,
          actorKind: 'MEMBER',
          actorId: p.membershipId,
          action: 'plan.copy',
          targetType: 'student_plan',
          targetId: id,
          beforeRevision: Number(plan.revision),
          afterRevision: Number(plan.revision) + 1,
          payload: { fromPlanId: body.fromPlanId, blocks: srcBlocks.length },
        });
        return { status: 200, body: await loadPlan(c, p, id) };
      }),
    );
    return reply.status(result.status).send(result.body);
  });
}
