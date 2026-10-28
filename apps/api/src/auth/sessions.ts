import type { Pool } from 'pg';
import { withTenantTx } from '../db/tenant.js';
import { errors } from '../errors.js';
import { verifyPassword } from './password.js';
import { generateToken, hashToken } from './tokens.js';
import type {
  DevicePrincipal,
  MemberPrincipal,
  MemberRole,
  StudentPrincipal,
} from './principal.js';

export const MEMBER_SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12시간
/** 기기 세션은 길게 둔다. 태블릿은 수업마다 다시 로그인하지 않고, 강사가 PC에서 학생을 바꾼다. */
export const DEVICE_SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90일
const LAST_SEEN_THROTTLE_MS = 60 * 1000;

interface MembershipRow {
  membership_id: string;
  academy_id: string;
  academy_name: string;
  role: MemberRole;
}

/**
 * 교사·원장 로그인. 성공 시 세션 토큰(쿠키 값)을 돌려준다.
 * 사용자가 여러 학원에 속하면 academyId로 선택해야 한다. 본인 membership 안에서만 고른다.
 */
export async function loginMember(
  pool: Pool,
  input: {
    email: string;
    password: string;
    academyId?: string | undefined;
    userAgent?: string | undefined;
  },
): Promise<{ token: string; expiresAt: Date; principal: MemberPrincipal }> {
  return withTenantTx(pool, { kind: 'AUTH' }, async (c) => {
    const u = await c.query<{
      id: string;
      password_hash: string;
      display_name: string;
      email: string;
    }>(
      `SELECT id, password_hash, display_name, email FROM users WHERE lower(email) = lower($1) AND status = 'ACTIVE'`,
      [input.email],
    );
    const user = u.rows[0];
    // 존재하지 않는 계정도 같은 비용·같은 메시지로 거부한다.
    const ok = user ? await verifyPassword(user.password_hash, input.password) : false;
    if (!user || !ok) throw errors.unauthenticated('이메일 또는 비밀번호가 올바르지 않습니다.');

    const m = await c.query<MembershipRow>(
      `SELECT m.id AS membership_id, m.academy_id, a.name AS academy_name, m.role
         FROM memberships m JOIN academies a ON a.id = m.academy_id
        WHERE m.user_id = $1 AND m.status = 'ACTIVE' ORDER BY a.name`,
      [user.id],
    );
    let membership: MembershipRow | undefined;
    if (input.academyId) membership = m.rows.find((r) => r.academy_id === input.academyId);
    else if (m.rows.length === 1) membership = m.rows[0];
    if (!membership) {
      if (m.rows.length > 1 && !input.academyId) {
        throw errors.validation(
          { academies: m.rows.map((r) => ({ id: r.academy_id, name: r.academy_name })) },
          '소속 학원이 여러 곳입니다. 학원을 선택해 주세요.',
        );
      }
      throw errors.unauthenticated('이 학원에 접근할 수 있는 계정이 아닙니다.');
    }

    const { token, hash } = generateToken();
    const expiresAt = new Date(Date.now() + MEMBER_SESSION_TTL_MS);
    const s = await c.query<{ id: string }>(
      `INSERT INTO auth_sessions (user_id, membership_id, token_hash, expires_at, user_agent)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [user.id, membership.membership_id, hash, expiresAt, input.userAgent ?? null],
    );
    return {
      token,
      expiresAt,
      principal: {
        kind: 'MEMBER',
        sessionId: s.rows[0]!.id,
        userId: user.id,
        membershipId: membership.membership_id,
        academyId: membership.academy_id,
        role: membership.role,
        displayName: user.display_name,
        email: user.email,
      },
    };
  });
}

/** 세션 쿠키 → MemberPrincipal. 만료·철회·비활성 계정은 null. */
export async function resolveMemberSession(
  pool: Pool,
  token: string,
): Promise<MemberPrincipal | null> {
  const hash = hashToken(token);
  return withTenantTx(pool, { kind: 'AUTH' }, async (c) => {
    const r = await c.query<{
      session_id: string;
      user_id: string;
      membership_id: string;
      academy_id: string;
      role: MemberRole;
      display_name: string;
      email: string;
      last_seen_at: Date;
    }>(
      `SELECT s.id AS session_id, u.id AS user_id, m.id AS membership_id, m.academy_id, m.role,
              u.display_name, u.email, s.last_seen_at
         FROM auth_sessions s
         JOIN users u ON u.id = s.user_id AND u.status = 'ACTIVE'
         JOIN memberships m ON m.id = s.membership_id AND m.status = 'ACTIVE'
        WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now()`,
      [hash],
    );
    const row = r.rows[0];
    if (!row) return null;
    if (Date.now() - row.last_seen_at.getTime() > LAST_SEEN_THROTTLE_MS) {
      await c.query('UPDATE auth_sessions SET last_seen_at = now() WHERE id = $1', [
        row.session_id,
      ]);
    }
    return {
      kind: 'MEMBER',
      sessionId: row.session_id,
      userId: row.user_id,
      membershipId: row.membership_id,
      academyId: row.academy_id,
      role: row.role,
      displayName: row.display_name,
      email: row.email,
    };
  });
}

export async function revokeMemberSession(pool: Pool, sessionId: string): Promise<void> {
  await withTenantTx(pool, { kind: 'AUTH' }, (c) =>
    c.query('UPDATE auth_sessions SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL', [
      sessionId,
    ]),
  );
}

// ---------------------------------------------------------------------------
// 기기 계정 (ADR-006)
// ---------------------------------------------------------------------------

/** 태블릿 기기 로그인. 아이디는 전체에서 유일하다. */
export async function loginDevice(
  pool: Pool,
  input: { loginId: string; password: string; userAgent?: string | undefined },
): Promise<{ token: string; expiresAt: Date; principal: DevicePrincipal | StudentPrincipal }> {
  const session = await withTenantTx(pool, { kind: 'AUTH' }, async (c) => {
    const d = await c.query<{ id: string; password_hash: string }>(
      `SELECT id, password_hash FROM devices WHERE lower(login_id) = lower($1) AND status = 'ACTIVE'`,
      [input.loginId],
    );
    const device = d.rows[0];
    const ok = device ? await verifyPassword(device.password_hash, input.password) : false;
    if (!device || !ok)
      throw errors.unauthenticated('기기 아이디 또는 비밀번호가 올바르지 않습니다.');
    const { token, hash } = generateToken();
    const expiresAt = new Date(Date.now() + DEVICE_SESSION_TTL_MS);
    await c.query(
      `INSERT INTO device_sessions (device_id, token_hash, expires_at, user_agent) VALUES ($1, $2, $3, $4)`,
      [device.id, hash, expiresAt, input.userAgent ?? null],
    );
    await c.query(`UPDATE devices SET last_seen_at = now() WHERE id = $1`, [device.id]);
    return { token, expiresAt };
  });
  const principal = await resolveDeviceSession(pool, session.token);
  if (!principal) throw errors.unauthenticated('기기 로그인에 실패했습니다.');
  return { ...session, principal };
}

/**
 * 기기 세션 쿠키 → 현재 할당에 따라 StudentPrincipal 또는 DevicePrincipal.
 * 학생 표시명은 학원 컨텍스트에서 읽는다 (AUTH 컨텍스트는 students를 열지 않는다).
 */
export async function resolveDeviceSession(
  pool: Pool,
  token: string,
): Promise<DevicePrincipal | StudentPrincipal | null> {
  const hash = hashToken(token);
  const row = await withTenantTx(pool, { kind: 'AUTH' }, async (c) => {
    const r = await c.query<{
      session_id: string;
      device_id: string;
      device_name: string;
      academy_id: string;
      last_seen_at: Date;
      assignment_id: string | null;
      student_id: string | null;
    }>(
      `SELECT s.id AS session_id, d.id AS device_id, d.name AS device_name, d.academy_id, s.last_seen_at,
              a.id AS assignment_id, a.student_id
         FROM device_sessions s
         JOIN devices d ON d.id = s.device_id AND d.status = 'ACTIVE'
         LEFT JOIN device_assignments a ON a.device_id = d.id AND a.released_at IS NULL
        WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now()`,
      [hash],
    );
    const x = r.rows[0];
    if (!x) return null;
    if (Date.now() - x.last_seen_at.getTime() > LAST_SEEN_THROTTLE_MS) {
      await c.query('UPDATE device_sessions SET last_seen_at = now() WHERE id = $1', [
        x.session_id,
      ]);
      await c.query('UPDATE devices SET last_seen_at = now() WHERE id = $1', [x.device_id]);
    }
    return x;
  });
  if (!row) return null;
  const base = {
    deviceSessionId: row.session_id,
    deviceId: row.device_id,
    deviceName: row.device_name,
    academyId: row.academy_id,
  };
  if (!row.assignment_id || !row.student_id) return { kind: 'DEVICE', ...base };
  const name = await withTenantTx(
    pool,
    { kind: 'SYSTEM', academyId: row.academy_id },
    async (c) =>
      (
        await c.query<{ display_name: string }>(
          `SELECT display_name FROM students WHERE id = $1 AND status = 'ACTIVE'`,
          [row.student_id],
        )
      ).rows[0]?.display_name,
  );
  if (!name) return { kind: 'DEVICE', ...base };
  return {
    kind: 'STUDENT',
    ...base,
    assignmentId: row.assignment_id,
    studentId: row.student_id,
    displayName: name,
  };
}

export async function revokeDeviceSession(pool: Pool, sessionId: string): Promise<void> {
  await withTenantTx(pool, { kind: 'AUTH' }, (c) =>
    c.query('UPDATE device_sessions SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL', [
      sessionId,
    ]),
  );
}
