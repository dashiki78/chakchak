import type { FastifyInstance } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import {
  AssignDeviceRequest,
  CreateDeviceRequest,
  UpdateDeviceRequest,
  type DeviceDto,
  type StudentListItemDto,
} from '@chakchak/contracts';
import { hashPassword } from '../auth/password.js';
import { requireMember } from '../auth/plugin.js';
import { tenantOf, type MemberPrincipal } from '../auth/principal.js';
import { releaseLeasesOfDevice } from '../ink/lease.js';
import { withTenantTx } from '../db/tenant.js';
import { AppError, errors } from '../errors.js';
import { audit } from '../lib/audit.js';
import { learningEvent } from '../lib/events.js';
import { idempotencyKeyOf, runIdempotent } from '../lib/idempotency.js';
import { loadCurrentActivity } from './learn.js';

const idParam = z.object({ id: z.uuid() });
const ONLINE_WINDOW_MS = 60_000;

function scope(p: MemberPrincipal) {
  return { academyId: p.academyId, actorKind: 'MEMBER' as const, actorId: p.membershipId };
}

interface DeviceRow {
  id: string;
  name: string;
  login_id: string;
  status: 'ACTIVE' | 'INACTIVE';
  last_seen_at: Date | null;
  assignment_id: string | null;
  student_id: string | null;
  student_name: string | null;
  session_id: string | null;
  assigned_at: Date | null;
}

export async function loadDevices(
  client: PoolClient,
  academyId: string,
  id?: string,
  isConnected: (deviceId: string) => boolean = () => false,
): Promise<DeviceDto[]> {
  const r = await client.query<DeviceRow>(
    `SELECT d.id, d.name, d.login_id, d.status, d.last_seen_at,
            a.id AS assignment_id, a.student_id, s.display_name AS student_name, a.session_id, a.assigned_at
       FROM devices d
       LEFT JOIN device_assignments a ON a.device_id = d.id AND a.released_at IS NULL
       LEFT JOIN students s ON s.id = a.student_id
      WHERE ($1::uuid IS NULL OR d.id = $1)
      ORDER BY d.name`,
    [id ?? null],
  );
  const out: DeviceDto[] = [];
  for (const d of r.rows) {
    let assignment: DeviceDto['assignment'] = null;
    if (d.assignment_id && d.student_id) {
      const act = await loadCurrentActivity(client, academyId, d.student_id);
      assignment = {
        id: d.assignment_id,
        studentId: d.student_id,
        studentName: d.student_name ?? '',
        sessionId: d.session_id,
        assignedAt: d.assigned_at!.toISOString(),
        activity: act.activity
          ? {
              blockTitle: act.activity.blockTitle,
              blockKind: act.activity.blockKind,
              unitLabel: act.activity.unit?.label ?? null,
              status: act.activity.unit?.status ?? act.activity.status,
              position: act.activity.position,
            }
          : null,
        progress: {
          total: act.outline.length,
          completed: act.outline.filter((o) => o.status === 'COMPLETED').length,
        },
      };
    }
    out.push({
      id: d.id,
      name: d.name,
      loginId: d.login_id,
      status: d.status,
      lastSeenAt: d.last_seen_at?.toISOString() ?? null,
      online:
        isConnected(d.id) ||
        (!!d.last_seen_at && Date.now() - d.last_seen_at.getTime() < ONLINE_WINDOW_MS),
      assignment,
    });
  }
  return out;
}

async function lockDevice(client: PoolClient, id: string) {
  const r = await client.query<{ id: string; name: string; status: string }>(
    `SELECT id, name, status FROM devices WHERE id = $1 FOR UPDATE`,
    [id],
  );
  if (!r.rows[0]) throw errors.notFound('기기를 찾을 수 없습니다.');
  return r.rows[0];
}

/** 현재 할당을 해제한다. 없으면 아무것도 하지 않는다. 돌려주는 값은 해제된 할당 ID. */
async function releaseActive(
  client: PoolClient,
  where: { deviceId?: string; studentId?: string },
  by: string,
  reason: 'LESSON_END' | 'REASSIGNED' | 'DEVICE_DISABLED',
): Promise<{ id: string; student_id: string; session_id: string | null; device_id: string }[]> {
  const r = await client.query<{
    id: string;
    student_id: string;
    session_id: string | null;
    device_id: string;
  }>(
    `UPDATE device_assignments
        SET released_at = now(), released_by_membership_id = $3, release_reason = $4
      WHERE released_at IS NULL AND ($1::uuid IS NULL OR device_id = $1) AND ($2::uuid IS NULL OR student_id = $2)
      RETURNING id, student_id, session_id, device_id`,
    [where.deviceId ?? null, where.studentId ?? null, by, reason],
  );
  return r.rows;
}

export async function deviceRoutes(app: FastifyInstance): Promise<void> {
  /** 기기 목록 + 현재 학생·활동 요약. 강사 PC가 몇 초마다 읽는다. */
  app.get('/api/v1/devices', async (req) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    return withTenantTx(app.pool, tenantOf(p), async (c) => ({
      devices: await loadDevices(c, p.academyId, undefined, (d) =>
        app.realtime.isDeviceConnected(d),
      ),
    }));
  });

  /** 할당 드롭다운용 학생 목록 */
  app.get('/api/v1/students', async (req) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    return withTenantTx(app.pool, tenantOf(p), async (c) => {
      const r = await c.query<{
        id: string;
        display_name: string;
        grade: string | null;
        device_name: string | null;
        in_today: boolean;
      }>(
        `SELECT s.id, s.display_name, s.grade, d.name AS device_name,
                EXISTS (SELECT 1 FROM session_students ss JOIN lesson_sessions ls ON ls.id = ss.session_id
                         WHERE ss.student_id = s.id AND ls.status <> 'ENDED'
                           AND ls.local_date >= (now() AT TIME ZONE 'Asia/Seoul')::date - 1) AS in_today
           FROM students s
           LEFT JOIN device_assignments a ON a.student_id = s.id AND a.released_at IS NULL
           LEFT JOIN devices d ON d.id = a.device_id
          WHERE s.status = 'ACTIVE' ORDER BY in_today DESC, s.display_name`,
      );
      const students: StudentListItemDto[] = r.rows.map((x) => ({
        id: x.id,
        displayName: x.display_name,
        grade: x.grade,
        assignedDeviceName: x.device_name,
        inTodaySession: x.in_today,
      }));
      return { students };
    });
  });

  app.post('/api/v1/devices', async (req, reply) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const body = CreateDeviceRequest.parse(req.body);
    const hash = await hashPassword(body.password);
    const dto = await withTenantTx(app.pool, tenantOf(p), async (c) => {
      const taken = await c.query(`SELECT 1 FROM devices WHERE lower(login_id) = lower($1)`, [
        body.loginId,
      ]);
      // 타 학원 기기 아이디는 RLS로 보이지 않으므로 INSERT 고유 제약으로 한 번 더 막는다.
      if (taken.rowCount)
        throw errors.validation({ loginId: body.loginId }, '이미 사용 중인 기기 아이디입니다.');
      let id: string;
      try {
        const r = await c.query<{ id: string }>(
          `INSERT INTO devices (academy_id, name, login_id, password_hash, created_by_membership_id)
           VALUES ($1, $2, $3, $4, $5) RETURNING id`,
          [p.academyId, body.name, body.loginId, hash, p.membershipId],
        );
        id = r.rows[0]!.id;
      } catch (e) {
        const code = (e as { code?: string; constraint?: string }).code;
        const constraint = (e as { constraint?: string }).constraint ?? '';
        if (code === '23505') {
          throw errors.validation(
            { loginId: body.loginId },
            constraint.includes('login')
              ? '이미 사용 중인 기기 아이디입니다.'
              : '같은 이름의 기기가 이미 있습니다.',
          );
        }
        throw e;
      }
      await audit(c, {
        academyId: p.academyId,
        actorKind: 'MEMBER',
        actorId: p.membershipId,
        action: 'device.create',
        targetType: 'device',
        targetId: id,
        payload: { name: body.name },
      });
      return (await loadDevices(c, p.academyId, id))[0]!;
    });
    return reply.status(201).send(dto);
  });

  app.patch('/api/v1/devices/:id', async (req) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = idParam.parse(req.params);
    const body = UpdateDeviceRequest.parse(req.body);
    const hash = body.password ? await hashPassword(body.password) : null;
    return withTenantTx(app.pool, tenantOf(p), async (c) => {
      await lockDevice(c, id);
      await c.query(
        `UPDATE devices SET name = COALESCE($2, name), password_hash = COALESCE($3, password_hash), status = COALESCE($4, status)
          WHERE id = $1`,
        [id, body.name ?? null, hash, body.status ?? null],
      );
      if (body.status === 'INACTIVE') {
        await releaseActive(c, { deviceId: id }, p.membershipId, 'DEVICE_DISABLED');
        // 비활성화한 기기의 세션은 AUTH 컨텍스트에서만 보이므로 별도 트랜잭션에서 철회
      }
      if (hash) {
        await audit(c, {
          academyId: p.academyId,
          actorKind: 'MEMBER',
          actorId: p.membershipId,
          action: 'device.password_reset',
          targetType: 'device',
          targetId: id,
        });
      }
      return (await loadDevices(c, p.academyId, id))[0]!;
    }).then(async (dto) => {
      if (body.status === 'INACTIVE' || hash) {
        await withTenantTx(app.pool, { kind: 'AUTH' }, (c) =>
          c.query(
            `UPDATE device_sessions SET revoked_at = now() WHERE device_id = $1 AND revoked_at IS NULL`,
            [id],
          ),
        );
      }
      return dto;
    });
  });

  /**
   * 학생 인(할당). 이 기기의 이전 학생과 이 학생의 다른 기기 할당을 REASSIGNED로 해제하고 새 할당을 만든다.
   * 태블릿은 다음 /auth/me 확인에서 학생 화면으로 바뀐다.
   */
  app.post('/api/v1/devices/:id/assign', async (req, reply) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = idParam.parse(req.params);
    const body = AssignDeviceRequest.parse(req.body);
    const key = idempotencyKeyOf(req);
    const affected: { deviceId: string; studentId: string; sessionId: string | null }[] = [];
    const result = await withTenantTx(app.pool, tenantOf(p), (c) =>
      runIdempotent(c, scope(p), key, 'device.assign', { id, ...body }, async () => {
        const device = await lockDevice(c, id);
        if (device.status !== 'ACTIVE')
          throw new AppError('INVALID_TRANSITION', '비활성 기기에는 학생을 할당할 수 없습니다.');
        const st = await c.query<{ id: string }>(
          `SELECT id FROM students WHERE id = $1 AND status = 'ACTIVE'`,
          [body.studentId],
        );
        if (!st.rows[0]) throw errors.notFound('학생을 찾을 수 없습니다.');
        let sessionId = body.sessionId ?? null;
        if (sessionId) {
          const ok = await c.query(`SELECT 1 FROM lesson_sessions WHERE id = $1`, [sessionId]);
          if (!ok.rowCount) throw errors.notFound('수업을 찾을 수 없습니다.');
        } else {
          const s = await c.query<{ id: string }>(
            `SELECT ls.id FROM session_students ss JOIN lesson_sessions ls ON ls.id = ss.session_id
              WHERE ss.student_id = $1 AND ls.status <> 'ENDED' ORDER BY ls.local_date DESC, ls.starts_at DESC LIMIT 1`,
            [body.studentId],
          );
          sessionId = s.rows[0]?.id ?? null;
        }
        const released = [
          ...(await releaseActive(c, { deviceId: id }, p.membershipId, 'REASSIGNED')),
          ...(await releaseActive(c, { studentId: body.studentId }, p.membershipId, 'REASSIGNED')),
        ];
        // 풀린 기기가 들고 있던 작성 lease는 새 기기가 바로 쓸 수 있게 지운다 (INK-06)
        for (const r of released) await releaseLeasesOfDevice(c, r.device_id);
        const a = await c.query<{ id: string }>(
          `INSERT INTO device_assignments (academy_id, device_id, student_id, session_id, assigned_by_membership_id)
           VALUES ($1, $2, $3, $4, $5) RETURNING id`,
          [p.academyId, id, body.studentId, sessionId, p.membershipId],
        );
        await audit(c, {
          academyId: p.academyId,
          actorKind: 'MEMBER',
          actorId: p.membershipId,
          action: 'device.assign',
          targetType: 'device',
          targetId: id,
          payload: {
            assignmentId: a.rows[0]!.id,
            studentId: body.studentId,
            released: released.map((r) => r.id),
          },
        });
        if (sessionId) {
          await learningEvent(c, {
            academyId: p.academyId,
            sessionId,
            studentId: body.studentId,
            actorKind: 'MEMBER',
            actorId: p.membershipId,
            type: 'device.assigned',
            payload: { deviceId: id, deviceName: device.name },
          });
        }
        affected.push({ deviceId: id, studentId: body.studentId, sessionId });
        for (const r of released)
          affected.push({
            deviceId: r.device_id,
            studentId: r.student_id,
            sessionId: r.session_id,
          });
        return { status: 200, body: (await loadDevices(c, p.academyId, id))[0]! };
      }),
    );
    for (const a of affected) {
      app.realtime.dropDevice(a.deviceId);
      app.realtime.notifyActivity({
        sessionId: a.sessionId,
        studentId: a.studentId,
        reason: 'assignment',
      });
    }
    return reply.status(result.status).send(result.body);
  });

  /** 학생 아웃(해제). 태블릿은 대기 화면으로 돌아간다. 수행 기록은 그대로 남는다. */
  app.post('/api/v1/devices/:id/release', async (req, reply) => {
    const p = requireMember(req, ['TEACHER', 'DIRECTOR']);
    const { id } = idParam.parse(req.params);
    const key = idempotencyKeyOf(req);
    const affected: { deviceId: string; studentId: string; sessionId: string | null }[] = [];
    const result = await withTenantTx(app.pool, tenantOf(p), (c) =>
      runIdempotent(c, scope(p), key, 'device.release', { id }, async () => {
        const device = await lockDevice(c, id);
        const released = await releaseActive(c, { deviceId: id }, p.membershipId, 'LESSON_END');
        await releaseLeasesOfDevice(c, id);
        for (const r of released) {
          await audit(c, {
            academyId: p.academyId,
            actorKind: 'MEMBER',
            actorId: p.membershipId,
            action: 'device.release',
            targetType: 'device',
            targetId: id,
            payload: { assignmentId: r.id, studentId: r.student_id },
          });
          if (r.session_id) {
            await learningEvent(c, {
              academyId: p.academyId,
              sessionId: r.session_id,
              studentId: r.student_id,
              actorKind: 'MEMBER',
              actorId: p.membershipId,
              type: 'device.released',
              payload: { deviceId: id, deviceName: device.name },
            });
          }
        }
        for (const r of released)
          affected.push({
            deviceId: r.device_id,
            studentId: r.student_id,
            sessionId: r.session_id,
          });
        return { status: 200, body: (await loadDevices(c, p.academyId, id))[0]! };
      }),
    );
    for (const a of affected) {
      app.realtime.dropDevice(a.deviceId);
      app.realtime.notifyActivity({
        sessionId: a.sessionId,
        studentId: a.studentId,
        reason: 'assignment',
      });
    }
    return reply.status(result.status).send(result.body);
  });
}
