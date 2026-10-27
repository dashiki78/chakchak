import type pg from 'pg';
import { hashPassword } from '../../src/auth/password.js';

export interface AcademyFixture {
  academyId: string;
  teacher: { userId: string; membershipId: string; email: string; password: string };
  director: { userId: string; membershipId: string; email: string; password: string };
  students: { id: string; name: string }[];
}

/** 학원 하나와 교사·원장·학생 N명을 만든다. 이메일 도메인 test.chakchak.local은 purge 대상이다. */
export async function createAcademyFixture(
  admin: pg.Pool,
  opts: { academyId: string; name: string; slug: string; studentCount?: number },
): Promise<AcademyFixture> {
  const password = 'test-password-1234';
  const hash = await hashPassword(password);
  await admin.query(`INSERT INTO academies (id, name) VALUES ($1, $2)`, [
    opts.academyId,
    opts.name,
  ]);

  async function member(role: 'TEACHER' | 'DIRECTOR') {
    const email = `${role.toLowerCase()}-${opts.slug}@test.chakchak.local`;
    const u = await admin.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, display_name) VALUES ($1, $2, $3) RETURNING id`,
      [email, hash, `${opts.name} ${role === 'TEACHER' ? '강사' : '원장'}`],
    );
    const m = await admin.query<{ id: string }>(
      `INSERT INTO memberships (academy_id, user_id, role) VALUES ($1, $2, $3) RETURNING id`,
      [opts.academyId, u.rows[0]!.id, role],
    );
    return { userId: u.rows[0]!.id, membershipId: m.rows[0]!.id, email, password };
  }
  const teacher = await member('TEACHER');
  const director = await member('DIRECTOR');

  const students: { id: string; name: string }[] = [];
  for (let i = 1; i <= (opts.studentCount ?? 2); i++) {
    const name = `${opts.name} 학생${i}`;
    const s = await admin.query<{ id: string }>(
      `INSERT INTO students (academy_id, display_name, grade) VALUES ($1, $2, '중1') RETURNING id`,
      [opts.academyId, name],
    );
    students.push({ id: s.rows[0]!.id, name });
  }
  return { academyId: opts.academyId, teacher, director, students };
}
