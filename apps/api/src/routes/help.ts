import type { FastifyInstance } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import {
  AcknowledgeHelpRequest,
  CreateHelpRequest,
  EndInterventionRequest,
  HelpRequestListQuery,
  ResolveHelpRequest,
  StartInterventionRequest,
  type HelpRequestDto,
  type InterventionDto,
  type StudentHelpStateResponse,
} from '@chakchak/contracts';
import { requireMember, requireStudent } from '../auth/plugin.js';
import { tenantOf, type MemberPrincipal, type StudentPrincipal } from '../auth/principal.js';
import { withTenantTx } from '../db/tenant.js';
import { AppError, errors } from '../errors.js';
import {
  ACTIVE_STATUSES,
  assertActive,
  createOrGetRequest,
  endIntervention,
  interventionDto,
  listInterventions,
  listRequests,
  loadIntervention,
  loadRequest,
  requestDto,
  type ActivityContext,
} from '../help/service.js';
import { audit } from '../lib/audit.js';
import { learningEvent } from '../lib/events.js';
import { idempotencyKeyOf, runIdempotent } from '../lib/idempotency.js';
import { loadCurrentActivity, originPointer } from './learn.js';
import { assertSessionAccess } from './sessions.js';
import { loadActiveAssignment, maybeAutoFallback, requestReturn } from '../fallback/service.js';

const idParam = z.object({ id: z.uuid() });

function scope(p: MemberPrincipal | StudentPrincipal) {
  return p.kind === 'MEMBER'
    ? { academyId: p.academyId, actorKind: 'MEMBER' as const, actorId: p.membershipId }
    : { academyId: p.academyId, actorKind: 'STUDENT' as const, actorId: p.studentId };
}

/** 학생의 현재 활동을 요청 맥락으로 바꾼다. 활동이 없으면 null. */
export async function currentContext(
  c: PoolClient,
  academyId: string,
  studentId: string,
): Promise<ActivityContext | null> {
  const act = await loadCurrentActivity(c, academyId, studentId);
  if (!act.session || !act.activity) return null;
  const a = act.activity;
  return {
    sessionId: act.session.id,
    studentId,
    blockExecutionId: a.blockExecutionId,
    blockKind: a.blockKind,
    blockTitle: a.blockTitle,
    blockPosition: a.position,
    unitExecutionId: a.unit?.executionId ?? null,
    unitLabel: a.unit?.label ?? null,
    unitStatus: a.unit?.status ?? null,
    attemptId: a.unit?.attempt.id ?? null,
    attemptNo: a.unit?.attempt.attemptNo ?? null,
    selfResult: a.unit?.attempt.selfResult ?? null,
    unitPosition: a.unitPosition,
  };
}

/** 담당 강사·원장만. 요청의 수업으로 접근 검사. */
async function assertRequestAccess(c: PoolClient, p: MemberPrincipal, sessionId: string) {
  const r = await c.query<{ class_id: string; teacher_membership_id: string }>(
    `SELECT class_id, teacher_membership_id FROM lesson_sessions WHERE id = $1`,
    [sessionId],
  );
  if (!r.rows[0]) throw errors.notFound('요청을 찾을 수 없습니다.');
  await assertSessionAccess(c, p, r.rows[0]);
}

export async function helpRoutes(app: FastifyInstance): Promise<void> {
  /**
   * 학생: 한 번 누르기 (HELP-01, 02 §6). 현재 블록·단위·시도·상태를 서버가 붙인다.
   * 같은 단위의 활성 요청이 있으면 새로 만들지 않고 그것을 돌려준다.
   */
  app.post('/api/v1/help-requests', async (req, reply) => {
    const p = requireStudent(req);
    CreateHelpRequest.parse(req.body ?? {});
    const key = idempotencyKeyOf(req);
    let notify: { sessionId: string; helpRequestId: string } | null = null;
    let fallbackAssigned = false;
    const result = await withTenantTx(app.pool, tenantOf(p), (c) =>
      runIdempotent(c, scope(p), key, 'help.create', {}, async () => {
        const ctx = await currentContext(c, p.academyId, p.studentId);
        if (!ctx)
          throw new AppError(
            'INVALID_TRANSITION',
            '지금은 진행 중인 활동이 없어 요청할 수 없습니다.',
          );
        const { row, created } = await createOrGetRequest(c, p.academyId, ctx, 'STUDENT');
        if (created) {
          notify = { sessionId: ctx.sessionId, helpRequestId: row.id };
          // 질문 접수와 자동 대체 배정은 한 명령으로 처리하되 별도 엔티티다. 후보가 없어도 질문은 생성된다 (06 §5-1)
          const ssRow = await c.query<{ id: string }>(
            `SELECT id FROM session_students WHERE session_id = $1 AND student_id = $2`,
            [ctx.sessionId, p.studentId],
          );
          if (ssRow.rows[0]) {
            const fb = await maybeAutoFallback(c, {
              academyId: p.academyId,
              sessionId: ctx.sessionId,
              sessionStudentId: ssRow.rows[0].id,
              studentId: p.studentId,
              origin: await originPointer(c, p.academyId, p.studentId),
            });
            if (fb) fallbackAssigned = true;
          }
        }
        return { status: created ? 201 : 200, body: requestDto(row) };
      }),
    );
    if (notify) {
      const n = notify as { sessionId: string; helpRequestId: string };
      app.realtime.notifyHelp({ ...n, studentId: p.studentId, reason: 'request' });
      if (fallbackAssigned)
        app.realtime.notifyActivity({
          sessionId: n.sessionId,
          studentId: p.studentId,
          reason: 'fallback',
        });
    }
    return reply.status(result.status).send(result.body);
  });

  /** 학생: 내 활성 요청과 지금 나를 지도 중인 강사 */
  app.get('/api/v1/me/help-requests', async (req) => {
    const p = requireStudent(req);
    return withTenantTx(app.pool, tenantOf(p), async (c): Promise<StudentHelpStateResponse> => {
      const active = await listRequests(c, { studentId: p.studentId, activeOnly: true });
      const open = await listInterventions(c, { studentId: p.studentId, openOnly: true });
      const i = open[0];
      return {
        active,
        intervention: i ? { id: i.id, teacherName: i.teacherName, startedAt: i.startedAt } : null,
      };
    });
  });

  /** 학생: 취소 (OPEN/ACKNOWLEDGED만). 지도 중이면 강사가 끝낸다. */
  app.post('/api/v1/help-requests/:id/cancel', async (req, reply) => {
    const p = requireStudent(req);
    const { id } = idParam.parse(req.params);
    const key = idempotencyKeyOf(req);
    let notify: { sessionId: string } | null = null;
    const result = await withTenantTx(app.pool, tenantOf(p), (c) =>
      runIdempotent(c, scope(p), key, 'help.cancel', { id }, async () => {
        const row = await loadRequest(c, id, true);
        if (!row || row.student_id !== p.studentId)
          throw errors.notFound('요청을 찾을 수 없습니다.');
        if (row.status === 'CANCELED') return { status: 200, body: requestDto(row) };
        if (row.status === 'IN_SERVICE')
          throw new AppError('INVALID_TRANSITION', '선생님이 지도 중이면 취소할 수 없습니다.');
        assertActive(row);
        await c.query(
          `UPDATE help_requests SET status = 'CANCELED', canceled_at = now(), revision = revision + 1 WHERE id = $1`,
          [id],
        );
        await learningEvent(c, {
          academyId: p.academyId,
          sessionId: row.session_id,
          studentId: p.studentId,
          actorKind: 'STUDENT',
          actorId: p.studentId,
          type: 'help.canceled',
          payload: { helpRequestId: id },
        });
        notify = { sessionId: row.session_id };
        return { status: 200, body: requestDto((await loadRequest(c, id))!) };
      }),
    );
    if (notify)
      app.realtime.notifyHelp({
        sessionId: (notify as { sessionId: string }).sessionId,
        studentId: p.studentId,
        helpRequestId: id,
        reason: 'cancel',
      });
    return reply.status(result.status).send(result.body);
  });

  /** 강사: 수업의 요청 목록 (기본 활성만, 오래된 것부터) */
  app.get('/api/v1/sessions/:id/help-requests', async (req) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = idParam.parse(req.params);
    const q = HelpRequestListQuery.parse(req.query);
    return withTenantTx(app.pool, tenantOf(p), async (c) => {
      await assertRequestAccess(c, p, id);
      const requests: HelpRequestDto[] = await listRequests(c, {
        sessionId: id,
        activeOnly: q.scope === 'active',
      });
      return { requests };
    });
  });

  /** 강사: 수업의 지도 구간 목록 (계획 시간과 비교하는 실제 개입 시간) */
  app.get('/api/v1/sessions/:id/interventions', async (req) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = idParam.parse(req.params);
    return withTenantTx(app.pool, tenantOf(p), async (c) => {
      await assertRequestAccess(c, p, id);
      const interventions: InterventionDto[] = await listInterventions(c, { sessionId: id });
      return { interventions };
    });
  });

  /** 강사: 읽음·재방문 약속. 대기 종료가 아니다 (02 §8). */
  app.post('/api/v1/help-requests/:id/acknowledge', async (req, reply) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = idParam.parse(req.params);
    const body = AcknowledgeHelpRequest.parse(req.body ?? {});
    const key = idempotencyKeyOf(req);
    let notify: { sessionId: string; studentId: string } | null = null;
    const result = await withTenantTx(app.pool, tenantOf(p), (c) =>
      runIdempotent(c, scope(p), key, 'help.acknowledge', { id, ...body }, async () => {
        const row = await loadRequest(c, id, true);
        if (!row) throw errors.notFound('요청을 찾을 수 없습니다.');
        await assertRequestAccess(c, p, row.session_id);
        assertActive(row);
        await c.query(
          `UPDATE help_requests
              SET status = CASE WHEN status = 'OPEN' THEN 'ACKNOWLEDGED' ELSE status END,
                  acknowledged_at = COALESCE(acknowledged_at, now()),
                  acknowledged_by_membership_id = COALESCE(acknowledged_by_membership_id, $2),
                  promised_at = CASE WHEN $3::int IS NULL THEN promised_at ELSE now() + ($3::int || ' minutes')::interval END,
                  revision = revision + 1
            WHERE id = $1`,
          [id, p.membershipId, body.promiseInMinutes ?? null],
        );
        await learningEvent(c, {
          academyId: p.academyId,
          sessionId: row.session_id,
          studentId: row.student_id,
          actorKind: 'MEMBER',
          actorId: p.membershipId,
          type: 'help.acknowledged',
          payload: { helpRequestId: id, promiseInMinutes: body.promiseInMinutes ?? null },
        });
        notify = { sessionId: row.session_id, studentId: row.student_id };
        return { status: 200, body: requestDto((await loadRequest(c, id))!) };
      }),
    );
    if (notify)
      app.realtime.notifyHelp({
        ...(notify as { sessionId: string; studentId: string }),
        helpRequestId: id,
        reason: 'acknowledge',
      });
    return reply.status(result.status).send(result.body);
  });

  /** 강사: 해결 기록. 복귀·읽음만으로 자동 해결하지 않는다 (02 §7). 열린 지도가 이 요청에 붙어 있으면 함께 끝낸다. */
  app.post('/api/v1/help-requests/:id/resolve', async (req, reply) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = idParam.parse(req.params);
    const body = ResolveHelpRequest.parse(req.body ?? {});
    const key = idempotencyKeyOf(req);
    let notify: { sessionId: string; studentId: string } | null = null;
    const result = await withTenantTx(app.pool, tenantOf(p), (c) =>
      runIdempotent(c, scope(p), key, 'help.resolve', { id, ...body }, async () => {
        const row = await loadRequest(c, id, true);
        if (!row) throw errors.notFound('요청을 찾을 수 없습니다.');
        await assertRequestAccess(c, p, row.session_id);
        if (row.status === 'RESOLVED') return { status: 200, body: requestDto(row) };
        assertActive(row);
        await c.query(
          `UPDATE help_requests SET status = 'RESOLVED', resolved_at = now(), resolved_by_membership_id = $2, resolution = $3, revision = revision + 1 WHERE id = $1`,
          [id, p.membershipId, body.resolution ?? null],
        );
        await c.query(
          `UPDATE teaching_interventions SET ended_at = now(), result = 'RESOLVED' WHERE help_request_id = $1 AND ended_at IS NULL`,
          [id],
        );
        await learningEvent(c, {
          academyId: p.academyId,
          sessionId: row.session_id,
          studentId: row.student_id,
          actorKind: 'MEMBER',
          actorId: p.membershipId,
          type: 'help.resolved',
          payload: { helpRequestId: id, resolution: body.resolution ?? null },
        });
        notify = { sessionId: row.session_id, studentId: row.student_id };
        return { status: 200, body: requestDto((await loadRequest(c, id))!) };
      }),
    );
    if (notify)
      app.realtime.notifyHelp({
        ...(notify as { sessionId: string; studentId: string }),
        helpRequestId: id,
        reason: 'resolve',
      });
    return reply.status(result.status).send(result.body);
  });

  /**
   * 강사: 실제 지도 시작 (02 §6 '실제 지도 시작'은 읽음과 다른 시각). 강사당 열린 지도는 하나이므로
   * 다른 학생을 지도 중이었다면 그 구간을 SWITCHED로 끝낸다. 학생의 활성 요청이 있으면 연결하고 IN_SERVICE로 바꾼다.
   */
  app.post('/api/v1/interventions/start', async (req, reply) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const body = StartInterventionRequest.parse(req.body);
    const key = idempotencyKeyOf(req);
    const notifies: {
      sessionId: string;
      studentId: string;
      helpRequestId: string | null;
      reason: string;
    }[] = [];
    let returnNotify: {
      sessionId: string;
      studentId: string;
      assignmentId: string;
      commandId: string | null;
    } | null = null;
    const result = await withTenantTx(app.pool, tenantOf(p), (c) =>
      runIdempotent(c, scope(p), key, 'intervention.start', body, async () => {
        // 학생의 현재 수업
        const ss = await c.query<{
          session_id: string;
          class_id: string;
          teacher_membership_id: string;
        }>(
          `SELECT ls.id AS session_id, ls.class_id, ls.teacher_membership_id
             FROM session_students st JOIN lesson_sessions ls ON ls.id = st.session_id
            WHERE st.student_id = $1 AND ls.status <> 'ENDED'
            ORDER BY ls.local_date DESC, ls.starts_at DESC LIMIT 1`,
          [body.studentId],
        );
        const sess = ss.rows[0];
        if (!sess) throw errors.notFound('학생의 진행 중인 수업이 없습니다.');
        await assertSessionAccess(c, p, sess);
        // 기존 열린 지도는 SWITCHED
        const open = await c.query<{ id: string }>(
          `SELECT id FROM teaching_interventions WHERE teacher_membership_id = $1 AND ended_at IS NULL FOR UPDATE`,
          [p.membershipId],
        );
        for (const o of open.rows) {
          const row = (await loadIntervention(c, o.id))!;
          if (row.student_id === body.studentId) {
            return { status: 200, body: interventionDto(row) }; // 이미 이 학생을 지도 중
          }
          await endIntervention(c, p.academyId, row, 'SWITCHED', null, p.membershipId);
          notifies.push({
            sessionId: row.session_id,
            studentId: row.student_id,
            helpRequestId: row.help_request_id,
            reason: 'intervention',
          });
        }
        let requestId: string | null = body.helpRequestId ?? null;
        if (requestId) {
          const r = await loadRequest(c, requestId, true);
          if (!r || r.student_id !== body.studentId)
            throw errors.notFound('요청을 찾을 수 없습니다.');
          if (!ACTIVE_STATUSES.includes(r.status)) requestId = null;
        } else {
          const r = await c.query<{ id: string }>(
            `SELECT id FROM help_requests WHERE student_id = $1 AND session_id = $2 AND status IN ('OPEN', 'ACKNOWLEDGED', 'IN_SERVICE')
              ORDER BY requested_at LIMIT 1 FOR UPDATE`,
            [body.studentId, sess.session_id],
          );
          requestId = r.rows[0]?.id ?? null;
        }
        const ins = await c.query<{ id: string }>(
          `INSERT INTO teaching_interventions (academy_id, session_id, teacher_membership_id, student_id, help_request_id)
           VALUES ($1, $2, $3, $4, $5) RETURNING id`,
          [p.academyId, sess.session_id, p.membershipId, body.studentId, requestId],
        );
        if (requestId) {
          await c.query(
            `UPDATE help_requests SET status = 'IN_SERVICE', service_started_at = COALESCE(service_started_at, now()),
                    acknowledged_at = COALESCE(acknowledged_at, now()), acknowledged_by_membership_id = COALESCE(acknowledged_by_membership_id, $2),
                    revision = revision + 1
              WHERE id = $1`,
            [requestId, p.membershipId],
          );
        }
        await learningEvent(c, {
          academyId: p.academyId,
          sessionId: sess.session_id,
          studentId: body.studentId,
          actorKind: 'MEMBER',
          actorId: p.membershipId,
          type: 'intervention.started',
          payload: { interventionId: ins.rows[0]!.id, helpRequestId: requestId },
        });
        notifies.push({
          sessionId: sess.session_id,
          studentId: body.studentId,
          helpRequestId: requestId,
          reason: 'service',
        });
        // 재개입: 대체학습 중이면 원래 과제로 복귀 명령을 보낸다 (02 §7). 학생 기기가 적용을 확인해야 끝난다
        const ssRow = await c.query<{ id: string }>(
          `SELECT id FROM session_students WHERE session_id = $1 AND student_id = $2`,
          [sess.session_id, body.studentId],
        );
        const fa = ssRow.rows[0] ? await loadActiveAssignment(c, ssRow.rows[0].id) : null;
        if (fa) {
          const r = await requestReturn(c, p.academyId, fa, p.membershipId);
          if (r.changed)
            returnNotify = {
              sessionId: sess.session_id,
              studentId: body.studentId,
              assignmentId: fa.id,
              commandId: r.commandId,
            };
        }
        return {
          status: 201,
          body: interventionDto((await loadIntervention(c, ins.rows[0]!.id))!),
        };
      }),
    );
    for (const n of notifies) app.realtime.notifyHelp(n);
    if (returnNotify) {
      const n = returnNotify as {
        sessionId: string;
        studentId: string;
        assignmentId: string;
        commandId: string | null;
      };
      if (n.commandId) app.realtime.notifyReturn({ ...n, commandId: n.commandId });
      else
        app.realtime.notifyActivity({
          sessionId: n.sessionId,
          studentId: n.studentId,
          reason: 'fallback',
        });
    }
    return reply.status(result.status).send(result.body);
  });

  /** 강사: 지도 종료. RESOLVED면 연결된 요청도 해결, CONTINUE/DEFERRED면 요청은 읽음 상태로 남는다. */
  app.post('/api/v1/interventions/:id/end', async (req, reply) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = idParam.parse(req.params);
    const body = EndInterventionRequest.parse(req.body);
    const key = idempotencyKeyOf(req);
    let notify: { sessionId: string; studentId: string; helpRequestId: string | null } | null =
      null;
    const result = await withTenantTx(app.pool, tenantOf(p), (c) =>
      runIdempotent(c, scope(p), key, 'intervention.end', { id, ...body }, async () => {
        const row = await loadIntervention(c, id, true);
        if (!row) throw errors.notFound('지도 기록을 찾을 수 없습니다.');
        await assertRequestAccess(c, p, row.session_id);
        if (row.teacher_membership_id !== p.membershipId && p.role !== 'DIRECTOR')
          throw errors.forbidden('다른 강사의 지도는 끝낼 수 없습니다.');
        await endIntervention(c, p.academyId, row, body.result, body.note ?? null, p.membershipId);
        await audit(c, {
          academyId: p.academyId,
          actorKind: 'MEMBER',
          actorId: p.membershipId,
          action: 'intervention.end',
          targetType: 'teaching_intervention',
          targetId: id,
          payload: { result: body.result },
        });
        notify = {
          sessionId: row.session_id,
          studentId: row.student_id,
          helpRequestId: row.help_request_id,
        };
        return { status: 200, body: interventionDto((await loadIntervention(c, id))!) };
      }),
    );
    if (notify)
      app.realtime.notifyHelp({
        ...(notify as { sessionId: string; studentId: string; helpRequestId: string | null }),
        reason: 'intervention',
      });
    return reply.status(result.status).send(result.body);
  });
}
