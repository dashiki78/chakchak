import type { Pool } from 'pg';
import { withTenantTx } from '../db/tenant.js';
import { errors } from '../errors.js';
import { verifyPassword } from './password.js';
import { generateToken, hashToken } from './tokens.js';
import type { MemberPrincipal, MemberRole, StudentPrincipal } from './principal.js';

export const MEMBER_SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12시간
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

/**
 * 학생 입장 토큰 교환. 토큰 자체가 학생 세션 자격증명이 된다(해시만 DB 보관).
 * 유효하면 device_id·last_seen을 기록하고 StudentPrincipal을 돌려준다.
 */
export async function redeemStudentToken(
  pool: Pool,
  input: { token: string; deviceId?: string | undefined },
): Promise<StudentPrincipal | null> {
  const hash = hashToken(input.token);
  return withTenantTx(pool, { kind: 'AUTH' }, async (c) => {
    const r = await c.query<{
      id: string;
      student_id: string;
      academy_id: string;
      expires_at: Date;
    }>(
      `SELECT id, student_id, academy_id, expires_at FROM student_access_sessions
        WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()`,
      [hash],
    );
    const row = r.rows[0];
    if (!row) return null;
    await c.query(
      `UPDATE student_access_sessions SET last_seen_at = now(), device_id = COALESCE($2, device_id) WHERE id = $1`,
      [row.id, input.deviceId ?? null],
    );
    // 학생 표시명은 학원 컨텍스트에서 읽는다 (AUTH 컨텍스트는 students를 열지 않는다).
    const name = await withTenantTx(
      pool,
      { kind: 'SYSTEM', academyId: row.academy_id },
      async (c2) =>
        (
          await c2.query<{ display_name: string }>(
            `SELECT display_name FROM students WHERE id = $1 AND status = 'ACTIVE'`,
            [row.student_id],
          )
        ).rows[0]?.display_name,
    );
    if (!name) return null;
    return {
      kind: 'STUDENT',
      accessSessionId: row.id,
      studentId: row.student_id,
      academyId: row.academy_id,
      displayName: name,
      expiresAt: row.expires_at,
    };
  });
}

/** 강사가 학생별 입장 토큰을 발급한다. 호출자는 이미 MEMBER 컨텍스트로 검증된 상태여야 한다. */
export async function issueStudentToken(
  pool: Pool,
  ctx: { academyId: string; membershipId: string },
  input: { studentId: string; ttlMs: number },
): Promise<{ token: string; expiresAt: Date; accessSessionId: string }> {
  const { token, hash } = generateToken();
  const expiresAt = new Date(Date.now() + input.ttlMs);
  return withTenantTx(
    pool,
    { kind: 'MEMBER', academyId: ctx.academyId, actorId: ctx.membershipId },
    async (c) => {
      const exists = await c.query('SELECT 1 FROM students WHERE id = $1 AND status = $2', [
        input.studentId,
        'ACTIVE',
      ]);
      if (exists.rowCount === 0) throw errors.notFound('학생을 찾을 수 없습니다.');
      const r = await c.query<{ id: string }>(
        `INSERT INTO student_access_sessions (academy_id, student_id, token_hash, expires_at, created_by_membership_id)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [ctx.academyId, input.studentId, hash, expiresAt, ctx.membershipId],
      );
      return { token, expiresAt, accessSessionId: r.rows[0]!.id };
    },
  );
}
