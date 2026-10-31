import type { FastifyInstance } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import {
  CreateFallbackAssignmentRequest,
  ReturnAppliedRequest,
  UpdateFallbackPolicyRequest,
  type FallbackAssignmentDto,
} from '@chakchak/contracts';
import { requireMember, requireStudent } from '../auth/plugin.js';
import { tenantOf, type MemberPrincipal, type StudentPrincipal } from '../auth/principal.js';
import { withTenantTx } from '../db/tenant.js';
import { AppError, errors } from '../errors.js';
import {
  applyReturn,
  assignmentDto,
  assignNew,
  assignResume,
  cancelAssignment,
  loadActiveAssignment,
  loadAssignment,
  markExposure,
  policyDto,
  recordRendered,
  requestReturn,
  savePolicy,
  type OriginPointer,
} from '../fallback/service.js';
import { audit } from '../lib/audit.js';
import { idempotencyKeyOf, runIdempotent } from '../lib/idempotency.js';
import { originPointer } from './learn.js';
import { loadPlanRow } from './plans.js';
import { assertSessionAccess } from './sessions.js';

const idParam = z.object({ id: z.uuid() });
const execParam = z.object({ executionId: z.uuid() });

function scope(p: MemberPrincipal | StudentPrincipal) {
  return p.kind === 'MEMBER'
    ? { academyId: p.academyId, actorKind: 'MEMBER' as const, actorId: p.membershipId }
    : { academyId: p.academyId, actorKind: 'STUDENT' as const, actorId: p.studentId };
}

/** 학생의 진행 중 수업·세션 학생 행. 담당 강사·원장만. */
async function studentSession(c: PoolClient, p: MemberPrincipal, studentId: string) {
  const r = await c.query<{
    session_student_id: string;
    session_id: string;
    class_id: string;
    teacher_membership_id: string;
  }>(
    `SELECT ss.id AS session_student_id, ls.id AS session_id, ls.class_id, ls.teacher_membership_id
       FROM session_students ss JOIN lesson_sessions ls ON ls.id = ss.session_id
      WHERE ss.student_id = $1 AND ls.status <> 'ENDED'
      ORDER BY ls.local_date DESC, ls.starts_at DESC LIMIT 1`,
    [studentId],
  );
  const row = r.rows[0];
  if (!row) throw errors.notFound('학생의 진행 중인 수업이 없습니다.');
  await assertSessionAccess(c, p, row);
  return row;
}

async function assertAssignmentAccess(c: PoolClient, p: MemberPrincipal, sessionId: string) {
  const r = await c.query<{ class_id: string; teacher_membership_id: string }>(
    `SELECT class_id, teacher_membership_id FROM lesson_sessions WHERE id = $1`,
    [sessionId],
  );
  if (!r.rows[0]) throw errors.notFound('대체학습을 찾을 수 없습니다.');
  await assertSessionAccess(c, p, r.rows[0]);
}

export async function fallbackRoutes(app: FastifyInstance): Promise<void> {
  /** 대체학습 규칙·후보 저장 (02 §7 사전 설정). 계획 게시 여부와 무관. */
  app.put('/api/v1/plans/:id/fallback', async (req) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = idParam.parse(req.params);
    const body = UpdateFallbackPolicyRequest.parse(req.body);
    return withTenantTx(app.pool, tenantOf(p), async (c) => {
      const plan = await loadPlanRow(c, p, id, true);
      if (plan.session_status === 'ENDED')
        throw new AppError('INVALID_TRANSITION', '끝난 수업의 설정은 바꿀 수 없습니다.');
      const before = (await policyDto(c, id, plan.student_id, plan.session_student_id)).revision;
      const policy = await savePolicy(c, p.academyId, id, body);
      await audit(c, {
        academyId: p.academyId,
        actorKind: 'MEMBER',
        actorId: p.membershipId,
        action: 'fallback.policy.update',
        targetType: 'fallback_policy',
        targetId: policy.id,
        beforeRevision: before,
        afterRevision: Number(policy.revision),
        payload: { autoEnabled: body.autoEnabled, candidates: body.candidates.length },
      });
      return policyDto(c, id, plan.student_id, plan.session_student_id);
    });
  });

  /** 강사 수동 배정: 새 문제(NEW) 또는 중단한 단위 이어 풀기(RESUME). 후보가 없으면 409 NO_ELIGIBLE_FALLBACK. */
  app.post('/api/v1/fallback-assignments', async (req, reply) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const body = CreateFallbackAssignmentRequest.parse(req.body);
    const key = idempotencyKeyOf(req);
    let notify: { sessionId: string; studentId: string } | null = null;
    const result = await withTenantTx(app.pool, tenantOf(p), (c) =>
      runIdempotent(c, scope(p), key, 'fallback.assign', body, async () => {
        const ss = await studentSession(c, p, body.studentId);
        const origin = await originPointer(c, p.academyId, body.studentId);
        const base = {
          academyId: p.academyId,
          sessionStudentId: ss.session_student_id,
          studentId: body.studentId,
          sessionId: ss.session_id,
          origin,
        };
        const row =
          body.mode === 'NEW'
            ? await assignNew(c, {
                ...base,
                by: 'MEMBER',
                membershipId: p.membershipId,
                originHelpRequestId: await activeRequestId(c, body.studentId, origin),
              })
            : await assignResume(c, {
                ...base,
                membershipId: p.membershipId,
                assignmentId: body.assignmentId,
              });
        await audit(c, {
          academyId: p.academyId,
          actorKind: 'MEMBER',
          actorId: p.membershipId,
          action: 'fallback.assign',
          targetType: 'fallback_assignment',
          targetId: row.id,
          payload: { mode: body.mode, studentId: body.studentId },
        });
        notify = { sessionId: ss.session_id, studentId: body.studentId };
        const dto: FallbackAssignmentDto = assignmentDto(row);
        return { status: 201, body: dto };
      }),
    );
    if (notify)
      app.realtime.notifyActivity({
        ...(notify as { sessionId: string; studentId: string }),
        reason: 'fallback',
      });
    return reply.status(result.status).send(result.body);
  });

  /** 복귀 요청 (재개입). 학생 기기가 적용을 확인할 때까지 ‘전달 대기’다. 두 번 눌러도 같은 commandId. */
  app.post('/api/v1/fallback-assignments/:id/return', async (req, reply) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = idParam.parse(req.params);
    const key = idempotencyKeyOf(req);
    let notify: { sessionId: string; studentId: string; commandId: string | null } | null = null;
    const result = await withTenantTx(app.pool, tenantOf(p), (c) =>
      runIdempotent(c, scope(p), key, 'fallback.return', { id }, async () => {
        const a = await loadAssignment(c, id, true);
        if (!a) throw errors.notFound('대체학습을 찾을 수 없습니다.');
        await assertAssignmentAccess(c, p, a.session_id);
        const r = await requestReturn(c, p.academyId, a, p.membershipId);
        if (r.changed)
          notify = { sessionId: a.session_id, studentId: a.student_id, commandId: r.commandId };
        const fresh = (await loadAssignment(c, id))!;
        return {
          status: 200,
          body: { assignment: assignmentDto(fresh), commandId: r.commandId, canceled: r.canceled },
        };
      }),
    );
    if (notify) {
      const n = notify as { sessionId: string; studentId: string; commandId: string | null };
      if (n.commandId)
        app.realtime.notifyReturn({ ...n, assignmentId: id, commandId: n.commandId });
      else
        app.realtime.notifyActivity({
          sessionId: n.sessionId,
          studentId: n.studentId,
          reason: 'fallback',
        });
    }
    return reply.status(result.status).send(result.body);
  });

  app.post('/api/v1/fallback-assignments/:id/cancel', async (req, reply) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = idParam.parse(req.params);
    const key = idempotencyKeyOf(req);
    let notify: { sessionId: string; studentId: string } | null = null;
    const result = await withTenantTx(app.pool, tenantOf(p), (c) =>
      runIdempotent(c, scope(p), key, 'fallback.cancel', { id }, async () => {
        const a = await loadAssignment(c, id, true);
        if (!a) throw errors.notFound('대체학습을 찾을 수 없습니다.');
        await assertAssignmentAccess(c, p, a.session_id);
        const fresh = await cancelAssignment(c, p.academyId, a, p.membershipId, 'teacher');
        notify = { sessionId: a.session_id, studentId: a.student_id };
        return { status: 200, body: assignmentDto(fresh) };
      }),
    );
    if (notify)
      app.realtime.notifyActivity({
        ...(notify as { sessionId: string; studentId: string }),
        reason: 'fallback',
      });
    return reply.status(result.status).send(result.body);
  });

  /**
   * 학생 기기가 단위를 표시했다 (02 §7 ‘표시 수신 확인 시 노출 처리’). 계획 단위든 대체 단위든 노출 이력을 남기고,
   * 대체 배정이면 RESERVED→ACTIVE. 멱등.
   */
  app.post('/api/v1/units/:executionId/rendered', async (req) => {
    const p = requireStudent(req);
    const { executionId } = execParam.parse(req.params);
    let notify: { sessionId: string } | null = null;
    const out = await withTenantTx(app.pool, tenantOf(p), async (c) => {
      const own = await c.query<{ session_id: string }>(
        `SELECT ss.session_id FROM unit_executions ue JOIN block_executions be ON be.id = ue.block_execution_id
           JOIN session_students ss ON ss.id = be.session_student_id WHERE ue.id = $1 AND ss.student_id = $2`,
        [executionId, p.studentId],
      );
      if (!own.rows[0]) throw errors.notFound('문제를 찾을 수 없습니다.');
      const r = await recordRendered(c, p.academyId, p.studentId, executionId);
      if (r.activated) notify = { sessionId: own.rows[0].session_id };
      return { assignment: r.assignment ? assignmentDto(r.assignment) : null };
    });
    if (notify)
      app.realtime.notifyActivity({
        sessionId: (notify as { sessionId: string }).sessionId,
        studentId: p.studentId,
        reason: 'fallback',
      });
    return out;
  });

  /** 학생 기기가 복귀 명령을 적용했다 (필기 전송을 마친 뒤). 같은 commandId는 한 번만 적용된다. */
  app.post('/api/v1/me/fallback/:id/return-applied', async (req) => {
    const p = requireStudent(req);
    const { id } = idParam.parse(req.params);
    const body = ReturnAppliedRequest.parse(req.body);
    const a = await withTenantTx(app.pool, tenantOf(p), async (c) => {
      const cur = await loadAssignment(c, id);
      if (!cur || cur.student_id !== p.studentId)
        throw errors.notFound('대체학습을 찾을 수 없습니다.');
      if (cur.unit_execution_id)
        await markExposure(c, p.studentId, cur.unit_execution_id, 'started').catch(() => undefined);
      return applyReturn(c, p.academyId, p.studentId, id, body.commandId);
    });
    app.realtime.notifyActivity({
      sessionId: a.session_id,
      studentId: p.studentId,
      reason: 'fallback',
    });
    return { assignment: assignmentDto(a) };
  });

  /** 학생: 내 진행 중 대체 배정 (화면 복구용) */
  app.get('/api/v1/me/fallback', async (req) => {
    const p = requireStudent(req);
    return withTenantTx(app.pool, tenantOf(p), async (c) => {
      const ss = await c.query<{ id: string }>(
        `SELECT ss.id FROM session_students ss JOIN lesson_sessions ls ON ls.id = ss.session_id
          WHERE ss.student_id = $1 AND ls.status <> 'ENDED' ORDER BY ls.local_date DESC, ls.starts_at DESC LIMIT 1`,
        [p.studentId],
      );
      if (!ss.rows[0]) return { active: null };
      const a = await loadActiveAssignment(c, ss.rows[0].id);
      return { active: a ? assignmentDto(a) : null };
    });
  });
}

async function activeRequestId(
  c: PoolClient,
  studentId: string,
  origin: OriginPointer,
): Promise<string | null> {
  if (!origin.blockExecutionId) return null;
  const r = await c.query<{ id: string }>(
    `SELECT id FROM help_requests WHERE student_id = $1 AND status IN ('OPEN', 'ACKNOWLEDGED', 'IN_SERVICE')
        AND (unit_execution_id = $2 OR ($2::uuid IS NULL AND block_execution_id = $3)) ORDER BY requested_at LIMIT 1`,
    [studentId, origin.unitExecutionId, origin.blockExecutionId],
  );
  return r.rows[0]?.id ?? null;
}
