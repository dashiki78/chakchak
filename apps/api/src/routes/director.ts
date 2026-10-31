import type { FastifyInstance } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import {
  AcknowledgeSupportRequest,
  CreateSupportRequest,
  UpdateSummaryRequest,
  type DirectorLiveResponse,
  type DirectorSessionDto,
  type SessionReportResponse,
  type StudentReportDto,
  type SupportRequestDto,
} from '@chakchak/contracts';
import { requireMember } from '../auth/plugin.js';
import { tenantOf, type MemberPrincipal } from '../auth/principal.js';
import { withTenantTx } from '../db/tenant.js';
import { AppError, errors } from '../errors.js';
import {
  directorStudent,
  lastActivityAt,
  listSupportRequests,
  loadSummary,
  loadSupportRequest,
  requiredGoalOf,
  studentReport,
  THRESHOLDS,
} from '../director/service.js';
import { audit } from '../lib/audit.js';
import { learningEvent } from '../lib/events.js';
import { idempotencyKeyOf, runIdempotent } from '../lib/idempotency.js';
import { assertSessionAccess, buildLiveStudents, loadSessionRow } from './sessions.js';

const idParam = z.object({ id: z.uuid() });
const studentParam = z.object({ id: z.uuid(), studentId: z.uuid() });

function scope(p: MemberPrincipal) {
  return { academyId: p.academyId, actorKind: 'MEMBER' as const, actorId: p.membershipId };
}

async function sessionAccessById(c: PoolClient, p: MemberPrincipal, sessionId: string) {
  const r = await c.query<{ class_id: string; teacher_membership_id: string }>(
    `SELECT class_id, teacher_membership_id FROM lesson_sessions WHERE id = $1`,
    [sessionId],
  );
  if (!r.rows[0]) throw errors.notFound('수업을 찾을 수 없습니다.');
  await assertSessionAccess(c, p, r.rows[0]);
}

export async function directorRoutes(app: FastifyInstance): Promise<void> {
  /**
   * 원장 관제 (01 R07, 03 §9): 오늘(및 진행 중) 수업마다 학생별 활동·대기·경보. 읽기 전용이며 학생 활동을 바꾸지 않는다.
   * 경보 기준은 조정 가능한 초기값(07)이고 강사 효율 순위는 만들지 않는다.
   */
  app.get('/api/v1/director/live', async (req) => {
    const p = requireMember(req, ['DIRECTOR']);
    return withTenantTx(app.pool, tenantOf(p), async (c): Promise<DirectorLiveResponse> => {
      const rows = await c.query<{
        id: string;
        class_name: string;
        teacher_name: string;
        teacher_membership_id: string;
        local_date: string;
        starts_at: Date;
        duration_minutes: number;
        status: 'SCHEDULED' | 'LIVE' | 'ENDED';
      }>(
        `SELECT ls.id, c.name AS class_name, u.display_name AS teacher_name, ls.teacher_membership_id,
                ls.local_date::text AS local_date, ls.starts_at, ls.duration_minutes, ls.status
           FROM lesson_sessions ls
           JOIN classes c ON c.id = ls.class_id
           JOIN memberships m ON m.id = ls.teacher_membership_id JOIN users u ON u.id = m.user_id
           JOIN academies a ON a.id = ls.academy_id
          WHERE ls.status = 'LIVE' OR (ls.status = 'SCHEDULED' AND ls.local_date = (now() AT TIME ZONE a.timezone)::date)
          ORDER BY ls.starts_at`,
      );
      const now = Date.now();
      const sessions: DirectorSessionDto[] = [];
      for (const s of rows.rows) {
        const { students } = await buildLiveStudents(c, app, { id: s.id });
        const endsAt = new Date(s.starts_at.getTime() + s.duration_minutes * 60_000);
        const dtos = [];
        for (const st of students) {
          dtos.push(
            directorStudent(
              st,
              {
                endsAt,
                status: s.status,
                requiredGoal: await requiredGoalOf(c, st.sessionStudentId),
                lastActivityAt: await lastActivityAt(c, s.id, st.studentId),
              },
              now,
            ),
          );
        }
        sessions.push({
          id: s.id,
          className: s.class_name,
          teacherName: s.teacher_name,
          teacherMembershipId: s.teacher_membership_id,
          localDate: s.local_date,
          startsAt: s.starts_at.toISOString(),
          endsAt: endsAt.toISOString(),
          durationMinutes: s.duration_minutes,
          status: s.status,
          minutesLeft: Math.floor((endsAt.getTime() - now) / 60_000),
          students: dtos,
          alertCount: dtos.reduce((n, d) => n + d.alerts.length, 0),
          support: await listSupportRequests(c, s.id),
        });
      }
      return { sessions, thresholds: THRESHOLDS, serverTime: new Date(now).toISOString() };
    });
  });

  /** 원장: ‘지원 필요’ 표시. 강사 라이브에 나타나고 강사가 확인 응답을 남긴다 (03 §9). */
  app.post('/api/v1/support-requests', async (req, reply) => {
    const p = requireMember(req, ['DIRECTOR']);
    const body = CreateSupportRequest.parse(req.body);
    const key = idempotencyKeyOf(req);
    let notify: { sessionId: string; studentId: string | null } | null = null;
    const result = await withTenantTx(app.pool, tenantOf(p), (c) =>
      runIdempotent(c, scope(p), key, 'support.create', body, async () => {
        await sessionAccessById(c, p, body.sessionId);
        if (body.studentId) {
          const ok = await c.query(
            `SELECT 1 FROM session_students WHERE session_id = $1 AND student_id = $2`,
            [body.sessionId, body.studentId],
          );
          if (!ok.rowCount) throw errors.notFound('이 수업의 학생이 아닙니다.');
        }
        const ins = await c.query<{ id: string }>(
          `INSERT INTO support_requests (academy_id, session_id, student_id, note, created_by_membership_id)
           VALUES ($1, $2, $3, $4, $5) RETURNING id`,
          [p.academyId, body.sessionId, body.studentId, body.note, p.membershipId],
        );
        await learningEvent(c, {
          academyId: p.academyId,
          sessionId: body.sessionId,
          studentId: body.studentId,
          actorKind: 'MEMBER',
          actorId: p.membershipId,
          type: 'support.requested',
          payload: { supportRequestId: ins.rows[0]!.id },
        });
        notify = { sessionId: body.sessionId, studentId: body.studentId };
        const dto: SupportRequestDto = (await loadSupportRequest(c, ins.rows[0]!.id))!;
        return { status: 201, body: dto };
      }),
    );
    if (notify) {
      const n = notify as { sessionId: string; studentId: string | null };
      app.realtime.publish(`session:${n.sessionId}`, {
        type: 'help.changed',
        sessionId: n.sessionId,
        studentId: n.studentId ?? '',
        helpRequestId: null,
        reason: 'support',
        at: new Date().toISOString(),
      });
    }
    return reply.status(result.status).send(result.body);
  });

  /** 강사(또는 원장): 지원 요청 확인 응답. ‘읽음’이 아니라 명시적 응답을 남긴다. */
  app.post('/api/v1/support-requests/:id/acknowledge', async (req, reply) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = idParam.parse(req.params);
    const body = AcknowledgeSupportRequest.parse(req.body ?? {});
    const key = idempotencyKeyOf(req);
    let sessionId: string | null = null;
    const result = await withTenantTx(app.pool, tenantOf(p), (c) =>
      runIdempotent(c, scope(p), key, 'support.ack', { id, ...body }, async () => {
        const r = await loadSupportRequest(c, id, true);
        if (!r) throw errors.notFound('지원 요청을 찾을 수 없습니다.');
        await sessionAccessById(c, p, r.sessionId);
        if (r.acknowledged) return { status: 200, body: r };
        await c.query(
          `UPDATE support_requests SET acknowledged_by_membership_id = $2, acknowledged_at = now(), response = $3, revision = revision + 1 WHERE id = $1`,
          [id, p.membershipId, body.response],
        );
        await learningEvent(c, {
          academyId: p.academyId,
          sessionId: r.sessionId,
          studentId: r.studentId,
          actorKind: 'MEMBER',
          actorId: p.membershipId,
          type: 'support.acknowledged',
          payload: { supportRequestId: id },
        });
        sessionId = r.sessionId;
        return { status: 200, body: (await loadSupportRequest(c, id))! };
      }),
    );
    if (sessionId)
      app.realtime.publish(`session:${sessionId}`, {
        type: 'help.changed',
        sessionId,
        studentId: '',
        helpRequestId: null,
        reason: 'support',
        at: new Date().toISOString(),
      });
    return reply.status(result.status).send(result.body);
  });

  app.get('/api/v1/sessions/:id/support-requests', async (req) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = idParam.parse(req.params);
    return withTenantTx(app.pool, tenantOf(p), async (c) => {
      await sessionAccessById(c, p, id);
      return { requests: await listSupportRequests(c, id) };
    });
  });

  /**
   * 수업 기록 (01 R07, 03 §9 /sessions/:id/report): 학생별 완료 범위·오답·강사 판정·미해결 요청·지도·대체학습·요약.
   * 종료 전에도 볼 수 있고, 종료가 미해결 요청을 해결로 바꾸지 않는다 (REPORT-01).
   */
  app.get('/api/v1/sessions/:id/report', async (req) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = idParam.parse(req.params);
    return withTenantTx(app.pool, tenantOf(p), async (c): Promise<SessionReportResponse> => {
      const row = await loadSessionRow(c, p, id);
      const st = await c.query<{
        session_student_id: string;
        student_id: string;
        display_name: string;
        attendance: StudentReportDto['attendance'];
        plan_status: StudentReportDto['planStatus'];
        required_goal: string | null;
        optional_goal: string | null;
      }>(
        `SELECT ss.id AS session_student_id, s.id AS student_id, s.display_name, ss.attendance,
                sp.status AS plan_status, sp.required_goal, sp.optional_goal
           FROM session_students ss JOIN students s ON s.id = ss.student_id
           JOIN student_plans sp ON sp.session_student_id = ss.id
          WHERE ss.session_id = $1 ORDER BY s.display_name`,
        [id],
      );
      const students: StudentReportDto[] = [];
      for (const x of st.rows) students.push(await studentReport(c, id, x));
      return {
        session: {
          id: row.id,
          className: row.class_name,
          teacherName: row.teacher_name,
          localDate: row.local_date,
          startsAt: row.starts_at.toISOString(),
          durationMinutes: row.duration_minutes,
          status: row.status,
        },
        students,
        support: await listSupportRequests(c, id),
        generatedAt: new Date().toISOString(),
      };
    });
  });

  /** 학생별 수업 요약 저장 (06 §2): 완료 범위·미해결 메모·RPM 숙제·다음 시작점. finalize면 확정 기록. */
  app.put('/api/v1/sessions/:id/students/:studentId/summary', async (req) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id, studentId } = studentParam.parse(req.params);
    const body = UpdateSummaryRequest.parse(req.body);
    return withTenantTx(app.pool, tenantOf(p), async (c) => {
      await loadSessionRow(c, p, id, true);
      const ss = await c.query<{ id: string }>(
        `SELECT id FROM session_students WHERE session_id = $1 AND student_id = $2`,
        [id, studentId],
      );
      if (!ss.rows[0]) throw errors.notFound('이 수업의 학생이 아닙니다.');
      const cur = await loadSummary(c, ss.rows[0].id);
      if ((cur?.revision ?? 0) !== body.expectedRevision)
        throw new AppError(
          'REVISION_CONFLICT',
          '다른 곳에서 먼저 저장되었습니다. 다시 불러와 주세요.',
          {
            details: { currentRevision: cur?.revision ?? 0 },
          },
        );
      await c.query(
        `INSERT INTO session_summaries (academy_id, session_student_id, completed_range, unresolved_notes, rpm_homework, next_start,
                                        finalized_by_membership_id, finalized_at, revision)
         VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $7 THEN $8::uuid END, CASE WHEN $7 THEN now() END, 1)
         ON CONFLICT (session_student_id) DO UPDATE SET
           completed_range = EXCLUDED.completed_range, unresolved_notes = EXCLUDED.unresolved_notes,
           rpm_homework = EXCLUDED.rpm_homework, next_start = EXCLUDED.next_start,
           finalized_by_membership_id = CASE WHEN $7 THEN $8::uuid ELSE session_summaries.finalized_by_membership_id END,
           finalized_at = CASE WHEN $7 THEN now() ELSE session_summaries.finalized_at END,
           revision = session_summaries.revision + 1`,
        [
          p.academyId,
          ss.rows[0].id,
          body.completedRange,
          body.unresolvedNotes,
          body.rpmHomework,
          body.nextStart,
          body.finalize,
          p.membershipId,
        ],
      );
      await audit(c, {
        academyId: p.academyId,
        actorKind: 'MEMBER',
        actorId: p.membershipId,
        action: 'session.summary.update',
        targetType: 'session_student',
        targetId: ss.rows[0].id,
        payload: { finalize: body.finalize },
      });
      await learningEvent(c, {
        academyId: p.academyId,
        sessionId: id,
        studentId,
        actorKind: 'MEMBER',
        actorId: p.membershipId,
        type: body.finalize ? 'session.summary.finalized' : 'session.summary.saved',
        payload: { nextStart: body.nextStart },
      });
      return { summary: (await loadSummary(c, ss.rows[0].id))! };
    });
  });
}
