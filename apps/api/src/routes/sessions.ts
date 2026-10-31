import type { FastifyInstance } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import {
  AddSessionStudentRequest,
  CreateSessionRequest,
  SessionListQuery,
  type Attendance,
  type ClassDto,
  type LiveSessionResponse,
  type LiveStudentDto,
  type PlanStatus,
  type SessionDto,
  type SessionListItemDto,
  type SessionStatus,
  SetFocusRequest,
} from '@chakchak/contracts';
import { requireMember } from '../auth/plugin.js';
import { tenantOf, type MemberPrincipal } from '../auth/principal.js';
import { withTenantTx } from '../db/tenant.js';
import { AppError, errors } from '../errors.js';
import { liveFallback } from '../fallback/service.js';
import { audit } from '../lib/audit.js';
import { learningEvent } from '../lib/events.js';
import { idempotencyKeyOf, runIdempotent } from '../lib/idempotency.js';
import { loadCurrentActivity } from './learn.js';
import { listInterventions, listRequests } from '../help/service.js';
import { listSupportRequests } from '../director/service.js';

const idParam = z.object({ id: z.uuid() });

function scope(p: MemberPrincipal) {
  return { academyId: p.academyId, actorKind: 'MEMBER' as const, actorId: p.membershipId };
}

// ---------------------------------------------------------------------------
// 접근 규칙: 원장은 학원 내 모든 수업. 강사는 자기 수업 또는 담당 반의 수업 (06 §2 '담당 교사').
// ---------------------------------------------------------------------------

interface SessionRow {
  id: string;
  class_id: string;
  class_name: string;
  teacher_membership_id: string;
  teacher_name: string;
  local_date: string;
  starts_at: Date;
  duration_minutes: number;
  status: SessionStatus;
  revision: string;
  tz: string;
}

const SESSION_SQL = `
  SELECT ls.id, ls.class_id, c.name AS class_name, ls.teacher_membership_id, u.display_name AS teacher_name,
         ls.local_date::text AS local_date, ls.starts_at, ls.duration_minutes, ls.status, ls.revision, a.timezone AS tz
    FROM lesson_sessions ls
    JOIN classes c ON c.id = ls.class_id
    JOIN memberships m ON m.id = ls.teacher_membership_id
    JOIN users u ON u.id = m.user_id
    JOIN academies a ON a.id = ls.academy_id`;

export async function loadSessionRow(
  c: PoolClient,
  p: MemberPrincipal,
  sessionId: string,
  lock = false,
): Promise<SessionRow> {
  const r = await c.query<SessionRow>(
    `${SESSION_SQL} WHERE ls.id = $1${lock ? ' FOR UPDATE OF ls' : ''}`,
    [sessionId],
  );
  const row = r.rows[0];
  if (!row) throw errors.notFound('수업을 찾을 수 없습니다.');
  await assertSessionAccess(c, p, row);
  return row;
}

export async function assertSessionAccess(
  c: PoolClient,
  p: MemberPrincipal,
  s: { class_id: string; teacher_membership_id: string },
): Promise<void> {
  if (p.role === 'DIRECTOR' || s.teacher_membership_id === p.membershipId) return;
  const ct = await c.query(
    `SELECT 1 FROM class_teachers WHERE class_id = $1 AND membership_id = $2
      AND (starts_on IS NULL OR starts_on <= current_date) AND (ends_on IS NULL OR ends_on >= current_date)`,
    [s.class_id, p.membershipId],
  );
  if (!ct.rowCount) throw errors.forbidden('담당 강사 또는 원장만 이 수업을 볼 수 있습니다.');
}

export async function loadSession(
  c: PoolClient,
  p: MemberPrincipal,
  sessionId: string,
): Promise<SessionDto> {
  const row = await loadSessionRow(c, p, sessionId);
  const st = await c.query<{
    session_student_id: string;
    student_id: string;
    display_name: string;
    grade: string | null;
    attendance: Attendance;
    plan_id: string;
    plan_status: PlanStatus;
    published_at: Date | null;
    block_count: string;
    estimated: string;
    exec_total: string;
    exec_completed: string;
    exec_active: string;
  }>(
    `SELECT ss.id AS session_student_id, s.id AS student_id, s.display_name, s.grade, ss.attendance,
            sp.id AS plan_id, sp.status AS plan_status, sp.published_at,
            (SELECT count(*) FROM plan_blocks pb WHERE pb.plan_id = sp.id) AS block_count,
            (SELECT COALESCE(sum(pb.estimated_minutes), 0) FROM plan_blocks pb WHERE pb.plan_id = sp.id) AS estimated,
            (SELECT count(*) FROM block_executions be WHERE be.session_student_id = ss.id) AS exec_total,
            (SELECT count(*) FROM block_executions be WHERE be.session_student_id = ss.id AND be.status = 'COMPLETED') AS exec_completed,
            (SELECT count(*) FROM block_executions be WHERE be.session_student_id = ss.id AND be.status = 'ACTIVE') AS exec_active
       FROM session_students ss
       JOIN students s ON s.id = ss.student_id
       JOIN student_plans sp ON sp.session_student_id = ss.id
      WHERE ss.session_id = $1
      ORDER BY s.display_name`,
    [sessionId],
  );
  return {
    id: row.id,
    classId: row.class_id,
    className: row.class_name,
    teacherMembershipId: row.teacher_membership_id,
    teacherName: row.teacher_name,
    localDate: row.local_date,
    startsAt: row.starts_at.toISOString(),
    durationMinutes: row.duration_minutes,
    status: row.status,
    revision: Number(row.revision),
    students: st.rows.map((x) => ({
      sessionStudentId: x.session_student_id,
      studentId: x.student_id,
      displayName: x.display_name,
      grade: x.grade,
      attendance: x.attendance,
      plan: {
        id: x.plan_id,
        status: x.plan_status,
        blockCount: Number(x.block_count),
        estimatedMinutes: Number(x.estimated),
        publishedAt: x.published_at?.toISOString() ?? null,
      },
      progress: {
        total: Number(x.exec_total),
        completed: Number(x.exec_completed),
        active: Number(x.exec_active),
      },
    })),
  };
}

/** 수업 참여 학생 행 + 빈 계획(DRAFT) 보장. 이미 있으면 그대로. */
async function ensureSessionStudent(
  c: PoolClient,
  academyId: string,
  sessionId: string,
  studentId: string,
): Promise<string> {
  const ss = await c.query<{ id: string }>(
    `INSERT INTO session_students (academy_id, session_id, student_id) VALUES ($1, $2, $3)
     ON CONFLICT (session_id, student_id) DO UPDATE SET updated_at = now() RETURNING id`,
    [academyId, sessionId, studentId],
  );
  await c.query(
    `INSERT INTO student_plans (academy_id, session_student_id) VALUES ($1, $2) ON CONFLICT (session_student_id) DO NOTHING`,
    [academyId, ss.rows[0]!.id],
  );
  return ss.rows[0]!.id;
}

// ---------------------------------------------------------------------------
// 라우트
// ---------------------------------------------------------------------------

/**
 * 수업의 학생별 라이브 상태 (강사 라이브·원장 관제 공용). 현재 활동·기기 연결·확인 대기·요청·지도·대체학습.
 */
export async function buildLiveStudents(
  c: PoolClient,
  app: FastifyInstance,
  row: { id: string },
): Promise<{
  students: LiveStudentDto[];
  queue: Awaited<ReturnType<typeof listRequests>>;
  interventions: Awaited<ReturnType<typeof listInterventions>>;
}> {
  const id = row.id;
  const st = await c.query<{
    session_student_id: string;
    student_id: string;
    display_name: string;
    grade: string | null;
    plan_status: PlanStatus;
    device_id: string | null;
    device_name: string | null;
    last_seen_at: Date | null;
    awaiting: boolean;
  }>(
    `SELECT ss.id AS session_student_id, s.id AS student_id, s.display_name, s.grade, sp.status AS plan_status,
            d.id AS device_id, d.name AS device_name, d.last_seen_at,
            EXISTS (SELECT 1 FROM block_executions be JOIN unit_executions ue ON ue.block_execution_id = be.id
                     WHERE be.session_student_id = ss.id AND ue.status = 'AWAITING_REVIEW') AS awaiting
       FROM session_students ss
       JOIN students s ON s.id = ss.student_id
       JOIN student_plans sp ON sp.session_student_id = ss.id
       LEFT JOIN device_assignments da ON da.student_id = s.id AND da.released_at IS NULL
       LEFT JOIN devices d ON d.id = da.device_id
      WHERE ss.session_id = $1 ORDER BY s.display_name`,
    [id],
  );
  const queue = await listRequests(c, { sessionId: id, activeOnly: true });
  const interventions = await listInterventions(c, { sessionId: id });
  const students: LiveStudentDto[] = [];
  for (const x of st.rows) {
    const act = await loadCurrentActivity(c, (await academyOf(c)) ?? '', x.student_id);
    const mine = interventions.filter((i) => i.studentId === x.student_id);
    const recent = x.last_seen_at ? Date.now() - x.last_seen_at.getTime() < 60_000 : false;
    students.push({
      sessionStudentId: x.session_student_id,
      studentId: x.student_id,
      displayName: x.display_name,
      grade: x.grade,
      device: x.device_id
        ? {
            deviceId: x.device_id,
            deviceName: x.device_name!,
            online: app.realtime.isDeviceConnected(x.device_id) || recent,
            lastSeenAt: x.last_seen_at?.toISOString() ?? null,
          }
        : null,
      activity: act.session?.id === id ? act.activity : null,
      outline: act.session?.id === id ? act.outline : [],
      planStatus: x.plan_status,
      awaitingReview: x.awaiting,
      helpRequests: queue.filter((q) => q.studentId === x.student_id),
      intervention: mine.find((i) => i.endedAt === null) ?? null,
      interventionSeconds: mine.reduce((sum, i) => sum + i.durationSeconds, 0),
      interventionCount: mine.length,
      fallback: await liveFallback(c, x.session_student_id, x.student_id),
    });
  }
  return { students, queue, interventions };
}

/** 트랜잭션의 학원 컨텍스트 (loadCurrentActivity가 academyId를 요구하지만 RLS가 범위를 정한다). */
async function academyOf(c: PoolClient): Promise<string | null> {
  const r = await c.query<{ id: string }>(`SELECT app_academy_id()::text AS id`);
  return r.rows[0]?.id || null;
}

export async function sessionRoutes(app: FastifyInstance): Promise<void> {
  /** 반 목록 (수업 만들기용). 담당 강사·등록 학생 포함. */
  app.get('/api/v1/classes', async (req) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    return withTenantTx(app.pool, tenantOf(p), async (c) => {
      const r = await c.query<{
        id: string;
        name: string;
        capacity: number | null;
        teachers: { membershipId: string; displayName: string }[];
        students: { id: string; displayName: string; grade: string | null }[];
      }>(
        `SELECT c.id, c.name, c.capacity,
                COALESCE((SELECT json_agg(json_build_object('membershipId', m.id, 'displayName', u.display_name) ORDER BY u.display_name)
                            FROM class_teachers ct JOIN memberships m ON m.id = ct.membership_id JOIN users u ON u.id = m.user_id
                           WHERE ct.class_id = c.id), '[]'::json) AS teachers,
                COALESCE((SELECT json_agg(json_build_object('id', s.id, 'displayName', s.display_name, 'grade', s.grade) ORDER BY s.display_name)
                            FROM class_enrollments ce JOIN students s ON s.id = ce.student_id
                           WHERE ce.class_id = c.id AND s.status = 'ACTIVE'
                             AND (ce.ends_on IS NULL OR ce.ends_on >= current_date)), '[]'::json) AS students
           FROM classes c ORDER BY c.name`,
      );
      const classes: ClassDto[] = r.rows;
      return { classes };
    });
  });

  /** 수업 목록 (기본 오늘 ±14일). 강사는 자기 수업·담당 반만. */
  app.get('/api/v1/sessions', async (req) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const q = SessionListQuery.parse(req.query);
    return withTenantTx(app.pool, tenantOf(p), async (c) => {
      const r = await c.query<{
        id: string;
        class_id: string;
        class_name: string;
        teacher_name: string;
        local_date: string;
        starts_at: Date;
        duration_minutes: number;
        status: SessionStatus;
        student_count: string;
        published_count: string;
      }>(
        `SELECT ls.id, ls.class_id, c.name AS class_name, u.display_name AS teacher_name, ls.local_date::text AS local_date,
                ls.starts_at, ls.duration_minutes, ls.status,
                (SELECT count(*) FROM session_students ss WHERE ss.session_id = ls.id) AS student_count,
                (SELECT count(*) FROM session_students ss JOIN student_plans sp ON sp.session_student_id = ss.id
                  WHERE ss.session_id = ls.id AND sp.status = 'PUBLISHED') AS published_count
           FROM lesson_sessions ls
           JOIN classes c ON c.id = ls.class_id
           JOIN memberships m ON m.id = ls.teacher_membership_id
           JOIN users u ON u.id = m.user_id
           JOIN academies a ON a.id = ls.academy_id
          WHERE ls.local_date BETWEEN COALESCE($1::date, (now() AT TIME ZONE a.timezone)::date - 14)
                                  AND COALESCE($2::date, (now() AT TIME ZONE a.timezone)::date + 14)
            AND ($3 OR ls.teacher_membership_id = $4
                 OR EXISTS (SELECT 1 FROM class_teachers ct WHERE ct.class_id = ls.class_id AND ct.membership_id = $4))
          ORDER BY ls.local_date DESC, ls.starts_at DESC`,
        [q.from ?? null, q.to ?? null, p.role === 'DIRECTOR', p.membershipId],
      );
      const sessions: SessionListItemDto[] = r.rows.map((x) => ({
        id: x.id,
        classId: x.class_id,
        className: x.class_name,
        teacherName: x.teacher_name,
        localDate: x.local_date,
        startsAt: x.starts_at.toISOString(),
        durationMinutes: x.duration_minutes,
        status: x.status,
        studentCount: Number(x.student_count),
        publishedPlanCount: Number(x.published_count),
      }));
      return { sessions };
    });
  });

  app.get('/api/v1/sessions/:id', async (req) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = idParam.parse(req.params);
    return withTenantTx(app.pool, tenantOf(p), (c) => loadSession(c, p, id));
  });

  /** 강사 라이브 (03 §8): 학생별 현재 활동·기기 연결·확인 대기. 실시간 이벤트를 받으면 다시 읽는다. */
  app.get('/api/v1/sessions/:id/live', async (req) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = idParam.parse(req.params);
    return withTenantTx(app.pool, tenantOf(p), async (c): Promise<LiveSessionResponse> => {
      const row = await loadSessionRow(c, p, id);
      const { students, queue, interventions } = await buildLiveStudents(c, app, row);
      return {
        session: {
          id: row.id,
          localDate: row.local_date,
          status: row.status,
          className: row.class_name,
          durationMinutes: row.duration_minutes,
        },
        students,
        queue,
        myIntervention:
          interventions.find(
            (i) => i.endedAt === null && i.teacherMembershipId === p.membershipId,
          ) ?? null,
        focus: app.realtime.getFocus(id, p.membershipId),
        support: await listSupportRequests(c, id),
        serverTime: new Date().toISOString(),
      };
    });
  });

  /**
   * 강사 PC가 선택한 학생을 같은 강사의 태블릿과 공유한다 (03 §8). 서버 메모리에만 두고 수업 채널로 알린다.
   * 태블릿은 ‘열기’를 눌러야 이동한다. 화면을 강제로 바꾸지 않는다.
   */
  app.put('/api/v1/sessions/:id/focus', async (req) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = idParam.parse(req.params);
    const body = SetFocusRequest.parse(req.body);
    await withTenantTx(app.pool, tenantOf(p), async (c) => {
      await loadSessionRow(c, p, id);
      if (body.studentId) {
        const ok = await c.query(
          `SELECT 1 FROM session_students WHERE session_id = $1 AND student_id = $2`,
          [id, body.studentId],
        );
        if (!ok.rowCount) throw errors.notFound('이 수업의 학생이 아닙니다.');
      }
    });
    return app.realtime.setFocus(id, p.membershipId, body.studentId);
  });

  /** 수업 만들기 (06 §2 POST /sessions). 담당은 요청한 강사(원장이면 반의 첫 담당 강사). 학생마다 빈 계획을 만든다. */
  app.post('/api/v1/sessions', async (req, reply) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const body = CreateSessionRequest.parse(req.body);
    const key = idempotencyKeyOf(req);
    const result = await withTenantTx(app.pool, tenantOf(p), (c) =>
      runIdempotent(c, scope(p), key, 'session.create', body, async () => {
        const cls = await c.query<{ id: string; tz: string }>(
          `SELECT c.id, a.timezone AS tz FROM classes c JOIN academies a ON a.id = c.academy_id WHERE c.id = $1`,
          [body.classId],
        );
        if (!cls.rows[0]) throw errors.notFound('반을 찾을 수 없습니다.');
        const teachers = await c.query<{ membership_id: string }>(
          `SELECT membership_id FROM class_teachers WHERE class_id = $1 ORDER BY created_at`,
          [body.classId],
        );
        const teacherIds = teachers.rows.map((t) => t.membership_id);
        let teacherMembershipId = p.membershipId;
        if (p.role === 'TEACHER') {
          if (!teacherIds.includes(p.membershipId))
            throw errors.forbidden('담당하지 않는 반의 수업은 만들 수 없습니다.');
        } else if (teacherIds[0]) {
          teacherMembershipId = teacherIds[0];
        }
        const enrolled = await c.query<{ student_id: string }>(
          `SELECT ce.student_id FROM class_enrollments ce JOIN students s ON s.id = ce.student_id
            WHERE ce.class_id = $1 AND s.status = 'ACTIVE' AND (ce.ends_on IS NULL OR ce.ends_on >= current_date)`,
          [body.classId],
        );
        const enrolledIds = enrolled.rows.map((r) => r.student_id);
        const studentIds = body.studentIds ?? enrolledIds;
        const notEnrolled = studentIds.filter((s) => !enrolledIds.includes(s));
        if (notEnrolled.length)
          throw errors.validation(
            { studentIds: notEnrolled },
            '이 반에 등록되지 않은 학생이 있습니다.',
          );
        const dup = await c.query(
          `SELECT 1 FROM lesson_sessions WHERE class_id = $1 AND local_date = $2::date AND status <> 'ENDED'`,
          [body.classId, body.localDate],
        );
        if (dup.rowCount)
          throw new AppError('INVALID_TRANSITION', '같은 날 이 반의 수업이 이미 있습니다.');
        const s = await c.query<{ id: string }>(
          `INSERT INTO lesson_sessions (academy_id, class_id, teacher_membership_id, local_date, starts_at, duration_minutes)
           VALUES ($1, $2, $3, $4::date, ($4 || ' ' || $5)::timestamp AT TIME ZONE $6, $7) RETURNING id`,
          [
            p.academyId,
            body.classId,
            teacherMembershipId,
            body.localDate,
            body.startTime,
            cls.rows[0].tz,
            body.durationMinutes,
          ],
        );
        const sessionId = s.rows[0]!.id;
        for (const sid of studentIds) await ensureSessionStudent(c, p.academyId, sessionId, sid);
        await audit(c, {
          academyId: p.academyId,
          actorKind: 'MEMBER',
          actorId: p.membershipId,
          action: 'session.create',
          targetType: 'lesson_session',
          targetId: sessionId,
          payload: {
            classId: body.classId,
            localDate: body.localDate,
            students: studentIds.length,
          },
        });
        return { status: 201, body: await loadSession(c, p, sessionId) };
      }),
    );
    return reply.status(result.status).send(result.body);
  });

  /** 수업에 학생 추가 (빈 계획 함께). 반 등록 여부는 확인하되 강제하지 않는다 — 보강 학생도 있을 수 있다. */
  app.post('/api/v1/sessions/:id/students', async (req, reply) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = idParam.parse(req.params);
    const body = AddSessionStudentRequest.parse(req.body);
    const dto = await withTenantTx(app.pool, tenantOf(p), async (c) => {
      const row = await loadSessionRow(c, p, id, true);
      if (row.status === 'ENDED')
        throw new AppError('INVALID_TRANSITION', '끝난 수업에는 학생을 추가할 수 없습니다.');
      const st = await c.query(`SELECT 1 FROM students WHERE id = $1 AND status = 'ACTIVE'`, [
        body.studentId,
      ]);
      if (!st.rowCount) throw errors.notFound('학생을 찾을 수 없습니다.');
      await ensureSessionStudent(c, p.academyId, id, body.studentId);
      await c.query(`UPDATE lesson_sessions SET revision = revision + 1 WHERE id = $1`, [id]);
      return loadSession(c, p, id);
    });
    return reply.status(201).send(dto);
  });

  /** 수업 시작 (06 §2 POST /sessions/:id/start): SCHEDULED → LIVE. 수행 인스턴스는 계획 게시 때 이미 만들어진다. */
  app.post('/api/v1/sessions/:id/start', async (req) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = idParam.parse(req.params);
    return withTenantTx(app.pool, tenantOf(p), async (c) => {
      const row = await loadSessionRow(c, p, id, true);
      if (row.status === 'ENDED')
        throw new AppError('INVALID_TRANSITION', '끝난 수업은 다시 시작할 수 없습니다.');
      if (row.status === 'SCHEDULED') {
        await c.query(
          `UPDATE lesson_sessions SET status = 'LIVE', revision = revision + 1 WHERE id = $1`,
          [id],
        );
        await learningEvent(c, {
          academyId: p.academyId,
          sessionId: id,
          studentId: null,
          actorKind: 'MEMBER',
          actorId: p.membershipId,
          type: 'session.started',
        });
      }
      return loadSession(c, p, id);
    });
  });

  /**
   * 수업 종료: LIVE/SCHEDULED → ENDED. 미해결 단위를 강제로 완료 처리하지 않는다 (02 §8).
   * 종료 보고(RPM 숙제·다음 시작점)는 M6.
   */
  app.post('/api/v1/sessions/:id/end', async (req) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = idParam.parse(req.params);
    return withTenantTx(app.pool, tenantOf(p), async (c) => {
      const row = await loadSessionRow(c, p, id, true);
      if (row.status !== 'ENDED') {
        await c.query(
          `UPDATE lesson_sessions SET status = 'ENDED', revision = revision + 1 WHERE id = $1`,
          [id],
        );
        await learningEvent(c, {
          academyId: p.academyId,
          sessionId: id,
          studentId: null,
          actorKind: 'MEMBER',
          actorId: p.membershipId,
          type: 'session.ended',
        });
      }
      return loadSession(c, p, id);
    });
  });
}
