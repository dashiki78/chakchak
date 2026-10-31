import pg from 'pg';

/** 테스트 fixture 생성·정리용. 마이그레이션 역할(RLS 미적용)로만 fixture를 만들고, 검증은 app 역할로 한다. */
export function migratorClient(): pg.Pool {
  return new pg.Pool({ connectionString: process.env.DATABASE_URL_MIGRATOR, max: 2 });
}

export function appPool(max = 1): pg.Pool {
  return new pg.Pool({ connectionString: process.env.DATABASE_URL_APP, max });
}

/** 테스트가 만든 학원과 그 하위 데이터를 모두 지운다. FK 순서를 따른다. */
export async function purgeAcademies(admin: pg.Pool, academyIds: string[]): Promise<void> {
  if (academyIds.length === 0) return;
  const tables = [
    'learning_events',
    'audit_events',
    'support_requests',
    'session_summaries',
    'problem_exposures',
    'problem_reservations',
    'teaching_interventions',
    'help_requests',
    'command_receipts',
    'attempts',
    'unit_executions',
    'block_executions',
    'fallback_assignments',
    'fallback_candidates',
    'fallback_policies',
    'plan_blocks',
    'answer_keys',
    'ink_operations',
    'ink_layers',
    'ink_documents',
    'unit_problems',
    'block_units',
    'block_versions',
    'block_templates',
    'problem_sources',
    'textbook_versions',
    'textbooks',
    'assets',
    'student_plans',
    'session_students',
    'device_assignments',
    'lesson_sessions',
    'class_enrollments',
    'class_teachers',
    'classes',
    'students',
  ];
  const client = await admin.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'UPDATE unit_executions SET current_attempt_id = NULL WHERE academy_id = ANY($1)',
      [academyIds],
    );
    // 대체 배정 ↔ 수행은 서로 참조한다(원래 위치·대체 수행). 원래 위치 참조를 먼저 비운다
    await client.query(
      `UPDATE fallback_assignments SET origin_block_execution_id = NULL, origin_unit_execution_id = NULL, origin_help_request_id = NULL
        WHERE academy_id = ANY($1)`,
      [academyIds],
    );
    for (const t of tables)
      await client.query(`DELETE FROM ${t} WHERE academy_id = ANY($1)`, [academyIds]);
    await client.query(
      'DELETE FROM device_sessions WHERE device_id IN (SELECT id FROM devices WHERE academy_id = ANY($1))',
      [academyIds],
    );
    await client.query('DELETE FROM devices WHERE academy_id = ANY($1)', [academyIds]);
    await client.query(
      'DELETE FROM auth_sessions WHERE membership_id IN (SELECT id FROM memberships WHERE academy_id = ANY($1))',
      [academyIds],
    );
    await client.query('DELETE FROM memberships WHERE academy_id = ANY($1)', [academyIds]);
    await client.query(
      'DELETE FROM users u WHERE NOT EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id) AND u.email LIKE $1',
      ['%@test.chakchak.local'],
    );
    await client.query('DELETE FROM academies WHERE id = ANY($1)', [academyIds]);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}
