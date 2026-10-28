/**
 * 개발용 시드. chakchak_migrator로 실행한다(RLS 미적용). 여러 번 실행해도 같은 결과(멱등).
 * 가상 학원 2곳, 원장·강사 각 1명, 학원 A 학생 6명·학원 B 학생 2명, 오늘 수업 1건, 태블릿 기기 계정.
 * 실제 학원·학생 데이터를 넣지 않는다.
 */
import pg from 'pg';
import { createHash, randomUUID } from 'node:crypto';
import { hashPassword } from '../auth/password.js';
import { loadEnv, allowedOrigins } from '../config/env.js';
import { ObjectStorage, objectKeyFor } from '../storage/s3.js';
import { buildSamplePdf, SAMPLE_TEXTBOOK_PAGES } from '../dev/sample-pdf.js';
import { assignBlockVersion } from './assign.js';

const url = process.env.DATABASE_URL_MIGRATOR;
if (!url) {
  console.error('DATABASE_URL_MIGRATOR가 설정되지 않았습니다.');
  process.exit(1);
}
const SEED_PASSWORD = process.env.SEED_PASSWORD ?? 'chakchak-dev-1234';

const ACADEMY_A = 'a0000000-0000-4000-8000-000000000001';
const ACADEMY_B = 'b0000000-0000-4000-8000-000000000002';

const pool = new pg.Pool({ connectionString: url, max: 1 });
const c = await pool.connect();

try {
  await c.query('BEGIN');
  const passwordHash = await hashPassword(SEED_PASSWORD);

  async function academy(id: string, name: string) {
    await c.query(
      `INSERT INTO academies (id, name) VALUES ($1, $2)
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name`,
      [id, name],
    );
  }
  async function member(
    academyId: string,
    email: string,
    displayName: string,
    role: 'DIRECTOR' | 'TEACHER',
  ) {
    const u = await c.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, display_name) VALUES ($1, $2, $3)
       ON CONFLICT ((lower(email))) DO UPDATE SET password_hash = EXCLUDED.password_hash, display_name = EXCLUDED.display_name
       RETURNING id`,
      [email, passwordHash, displayName],
    );
    const m = await c.query<{ id: string }>(
      `INSERT INTO memberships (academy_id, user_id, role) VALUES ($1, $2, $3)
       ON CONFLICT (academy_id, user_id) DO UPDATE SET role = EXCLUDED.role, status = 'ACTIVE'
       RETURNING id`,
      [academyId, u.rows[0]!.id, role],
    );
    return m.rows[0]!.id;
  }
  async function student(academyId: string, name: string, grade: string) {
    const existing = await c.query<{ id: string }>(
      `SELECT id FROM students WHERE academy_id = $1 AND display_name = $2`,
      [academyId, name],
    );
    if (existing.rows[0]) return existing.rows[0].id;
    const r = await c.query<{ id: string }>(
      `INSERT INTO students (academy_id, display_name, grade) VALUES ($1, $2, $3) RETURNING id`,
      [academyId, name, grade],
    );
    return r.rows[0]!.id;
  }

  // --- 학원 A: 시연 기본 학원 ---
  await academy(ACADEMY_A, '느낌표수학학원 (데모)');
  await member(ACADEMY_A, 'director-a@chakchak.local', '데모 원장', 'DIRECTOR');
  const teacherA = await member(ACADEMY_A, 'teacher-a@chakchak.local', '데모 강사', 'TEACHER');
  const studentsA: { id: string; name: string }[] = [];
  for (const [name, grade] of [
    ['김하늘', '중1'],
    ['이도윤', '중1'],
    ['박서연', '중2'],
    ['최준우', '중2'],
    ['정지민', '중1'],
    ['한예준', '중3'],
  ] as const) {
    studentsA.push({ id: await student(ACADEMY_A, name, grade), name });
  }

  // --- 학원 B: 권한 분리 검증용 ---
  await academy(ACADEMY_B, '두번째학원 (분리 검증)');
  await member(ACADEMY_B, 'director-b@chakchak.local', 'B 원장', 'DIRECTOR');
  const teacherB = await member(ACADEMY_B, 'teacher-b@chakchak.local', 'B 강사', 'TEACHER');
  const studentsB = [
    { id: await student(ACADEMY_B, '오민서', '중2'), name: '오민서' },
    { id: await student(ACADEMY_B, '윤재희', '중1'), name: '윤재희' },
  ];

  // --- 반·담당·등록 ---
  async function klass(
    academyId: string,
    name: string,
    teacherMembershipId: string,
    studentIds: string[],
  ) {
    const existing = await c.query<{ id: string }>(
      `SELECT id FROM classes WHERE academy_id = $1 AND name = $2`,
      [academyId, name],
    );
    const classId =
      existing.rows[0]?.id ??
      (
        await c.query<{ id: string }>(
          `INSERT INTO classes (academy_id, name, class_type, capacity) VALUES ($1, $2, 'INDIVIDUAL', 6) RETURNING id`,
          [academyId, name],
        )
      ).rows[0]!.id;
    await c.query(
      `INSERT INTO class_teachers (academy_id, class_id, membership_id) VALUES ($1, $2, $3) ON CONFLICT (class_id, membership_id) DO NOTHING`,
      [academyId, classId, teacherMembershipId],
    );
    for (const sid of studentIds) {
      await c.query(
        `INSERT INTO class_enrollments (academy_id, class_id, student_id) VALUES ($1, $2, $3) ON CONFLICT (class_id, student_id) DO NOTHING`,
        [academyId, classId, sid],
      );
    }
    return classId;
  }
  const classA = await klass(
    ACADEMY_A,
    '중등 개별 A반',
    teacherA,
    studentsA.map((s) => s.id),
  );
  const classB = await klass(
    ACADEMY_B,
    'B 개별반',
    teacherB,
    studentsB.map((s) => s.id),
  );

  // --- 오늘 수업 (학원 시간대 Asia/Seoul 기준 날짜, 19:00 시작, 120분) ---
  async function session(
    academyId: string,
    classId: string,
    teacherMembershipId: string,
    studentIds: string[],
  ) {
    const r = await c.query<{ id: string }>(
      `WITH today AS (SELECT (now() AT TIME ZONE 'Asia/Seoul')::date AS d)
       INSERT INTO lesson_sessions (academy_id, class_id, teacher_membership_id, local_date, starts_at, duration_minutes)
       SELECT $1, $2, $3, d, (d::text || ' 19:00')::timestamp AT TIME ZONE 'Asia/Seoul', 120 FROM today
       WHERE NOT EXISTS (SELECT 1 FROM lesson_sessions ls, today WHERE ls.class_id = $2 AND ls.local_date = today.d)
       RETURNING id`,
      [academyId, classId, teacherMembershipId],
    );
    const sessionId =
      r.rows[0]?.id ??
      (
        await c.query<{ id: string }>(
          `SELECT id FROM lesson_sessions WHERE class_id = $1 AND local_date = (now() AT TIME ZONE 'Asia/Seoul')::date`,
          [classId],
        )
      ).rows[0]!.id;
    for (const sid of studentIds) {
      const ss = await c.query<{ id: string }>(
        `INSERT INTO session_students (academy_id, session_id, student_id) VALUES ($1, $2, $3)
         ON CONFLICT (session_id, student_id) DO UPDATE SET attendance = session_students.attendance RETURNING id`,
        [academyId, sessionId, sid],
      );
      await c.query(
        `INSERT INTO student_plans (academy_id, session_student_id) VALUES ($1, $2) ON CONFLICT (session_student_id) DO NOTHING`,
        [academyId, ss.rows[0]!.id],
      );
    }
    return sessionId;
  }
  const sessionA = await session(
    ACADEMY_A,
    classA,
    teacherA,
    studentsA.map((s) => s.id),
  );
  await session(
    ACADEMY_B,
    classB,
    teacherB,
    studentsB.map((s) => s.id),
  );

  // --- 기기 계정 (ADR-006): 학원 A 태블릿 6대, 학원 B 1대. 비밀번호는 SEED_PASSWORD ---
  async function device(academyId: string, name: string, loginId: string, creator: string) {
    await c.query(
      `INSERT INTO devices (academy_id, name, login_id, password_hash, created_by_membership_id)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (academy_id, name) DO UPDATE SET password_hash = EXCLUDED.password_hash, status = 'ACTIVE'`,
      [academyId, name, loginId, passwordHash, creator],
    );
  }
  const deviceAccounts: string[] = [];
  for (let i = 1; i <= 6; i++) {
    await device(ACADEMY_A, `태블릿 ${i}`, `tablet-${i}`, teacherA);
    deviceAccounts.push(`tablet-${i}`);
  }
  await device(ACADEMY_B, 'B 태블릿 1', 'tablet-b1', teacherB);

  // --- 예시 교재 PDF (직접 제작, M1 크롭 작업실용). 실제 교재 원본은 넣지 않는다 ---
  const SAMPLE_TITLE = '예시 교재 (직접 제작)';
  const existingBook = await c.query<{ id: string }>(
    `SELECT id FROM textbooks WHERE academy_id = $1 AND title = $2`,
    [ACADEMY_A, SAMPLE_TITLE],
  );
  let sampleBookNote = '이미 있음';
  if (!existingBook.rows[0]) {
    const env = loadEnv();
    const storage = new ObjectStorage(env);
    await storage.ensureBucket(allowedOrigins(env));
    const pdf = buildSamplePdf(SAMPLE_TEXTBOOK_PAGES);
    const assetId = randomUUID();
    const key = objectKeyFor(ACADEMY_A, 'TEXTBOOK_PDF', assetId, 'application/pdf');
    await storage.put(key, pdf, 'application/pdf');
    await c.query(
      `INSERT INTO assets (id, academy_id, kind, object_key, mime, size_bytes, sha256, status, created_by_membership_id)
       VALUES ($1, $2, 'TEXTBOOK_PDF', $3, 'application/pdf', $4, $5, 'READY', $6)`,
      [
        assetId,
        ACADEMY_A,
        key,
        pdf.length,
        createHash('sha256').update(pdf).digest('hex'),
        teacherA,
      ],
    );
    const tb = await c.query<{ id: string }>(
      `INSERT INTO textbooks (academy_id, title, grade, subject, created_by_membership_id)
       VALUES ($1, $2, '중1', '수학', $3) RETURNING id`,
      [ACADEMY_A, SAMPLE_TITLE, teacherA],
    );
    await c.query(
      `INSERT INTO textbook_versions (academy_id, textbook_id, source_pdf_asset_id, version, page_count)
       VALUES ($1, $2, $3, 1, $4)`,
      [ACADEMY_A, tb.rows[0]!.id, assetId, SAMPLE_TEXTBOOK_PAGES.length],
    );
    sampleBookNote = '새로 등록 (3페이지)';
  }

  // --- 시드 배정 (08 M1: 계획 UI 없이 DB 시드로만). 학원 A의 최신 게시 블록을 아직 배정이 없는 학생에게 ---
  const latestPublished = await c.query<{ id: string; title_snapshot: string }>(
    `SELECT bv.id, bv.title_snapshot FROM block_versions bv JOIN block_templates bt ON bt.id = bv.template_id
      WHERE bv.academy_id = $1 AND bv.status = 'PUBLISHED' AND bt.kind = 'SINGLE_PROBLEM'
      ORDER BY bv.published_at DESC LIMIT 1`,
    [ACADEMY_A],
  );
  let assignedCount = 0;
  if (latestPublished.rows[0]) {
    for (const s of studentsA) {
      const has = await c.query(
        `SELECT 1 FROM block_executions be JOIN session_students ss ON ss.id = be.session_student_id
          WHERE ss.session_id = $1 AND ss.student_id = $2 LIMIT 1`,
        [sessionA, s.id],
      );
      if (has.rowCount) continue;
      await assignBlockVersion(c, {
        academyId: ACADEMY_A,
        sessionId: sessionA,
        studentId: s.id,
        blockVersionId: latestPublished.rows[0].id,
      });
      assignedCount++;
    }
  }

  await c.query('COMMIT');

  console.log('\n시드 완료.');
  console.log(`\n예시 교재: ${sampleBookNote}`);
  if (latestPublished.rows[0]) {
    console.log(
      `오늘 수업 배정: "${latestPublished.rows[0].title_snapshot}" → 학생 ${assignedCount}명 새로 배정 (이미 배정된 학생은 유지)`,
    );
  } else {
    console.log(
      '오늘 수업 배정: 게시된 한 문제 블록이 없어 건너뜀. 교재함에서 크롭→정답→게시 후 pnpm db:seed를 다시 실행하면 배정된다.',
    );
  }
  console.log(`\n교사·원장 계정 (비밀번호: ${SEED_PASSWORD})`);
  console.log('  학원 A  director-a@chakchak.local / teacher-a@chakchak.local');
  console.log('  학원 B  director-b@chakchak.local / teacher-b@chakchak.local');
  console.log(`\n오늘 수업 ID (학원 A): ${sessionA}`);
  console.log(`\n태블릿 기기 계정 (비밀번호: ${SEED_PASSWORD})`);
  console.log(`  학원 A  ${deviceAccounts.join(', ')}`);
  console.log('  학원 B  tablet-b1');
  console.log(
    '\n태블릿에서 기기 계정으로 로그인한 뒤, 강사 PC의 [태블릿] 화면에서 학생을 인/아웃한다.\n',
  );
} catch (e) {
  await c.query('ROLLBACK');
  throw e;
} finally {
  c.release();
  await pool.end();
}
