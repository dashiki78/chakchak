import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTenantTx } from '../../src/db/tenant.js';
import { appPool, migratorClient, purgeAcademies } from '../helpers/db.js';

/**
 * AUTH-04: 커넥션 풀 재사용 시 이전 요청의 학원 컨텍스트가 다음 요청에 남지 않는다.
 * AUTH-01(일부): 타 학원 행은 읽기·쓰기 모두 거부된다.
 * 풀 크기를 1로 고정해 모든 트랜잭션이 같은 물리 연결을 재사용하도록 강제한다.
 */
describe('tenant context (AUTH-04, AUTH-01)', () => {
  const admin = migratorClient();
  const pool = appPool(1);
  const A = '0a000000-0000-4000-8000-000000000001';
  const B = '0b000000-0000-4000-8000-000000000002';

  beforeAll(async () => {
    await purgeAcademies(admin, [A, B]);
    await admin.query(`INSERT INTO academies (id, name) VALUES ($1, '학원 A'), ($2, '학원 B')`, [
      A,
      B,
    ]);
    await admin.query(
      `INSERT INTO students (academy_id, display_name) VALUES ($1, 'A 학생'), ($2, 'B 학생')`,
      [A, B],
    );
  });

  afterAll(async () => {
    await purgeAcademies(admin, [A, B]);
    await pool.end();
    await admin.end();
  });

  it('컨텍스트 없는 접근은 어떤 학원 행도 보지 못한다', async () => {
    const r = await pool.query('SELECT count(*)::int AS n FROM students');
    expect(r.rows[0].n).toBe(0);
  });

  it('학원 A 컨텍스트는 A 행만, 이어지는 B 컨텍스트는 B 행만 본다 (같은 연결 재사용)', async () => {
    const a = await withTenantTx(pool, { kind: 'SYSTEM', academyId: A }, async (c) =>
      (await c.query('SELECT display_name FROM students ORDER BY 1')).rows.map(
        (r) => r.display_name,
      ),
    );
    expect(a).toEqual(['A 학생']);

    const b = await withTenantTx(pool, { kind: 'SYSTEM', academyId: B }, async (c) =>
      (await c.query('SELECT display_name FROM students ORDER BY 1')).rows.map(
        (r) => r.display_name,
      ),
    );
    expect(b).toEqual(['B 학생']);

    // 트랜잭션 밖(같은 연결)에서는 다시 아무것도 보이지 않아야 한다.
    const after = await pool.query('SELECT count(*)::int AS n FROM students');
    expect(after.rows[0].n).toBe(0);
    const setting = await pool.query(`SELECT current_setting('app.academy_id', true) AS v`);
    expect(setting.rows[0].v ?? '').toBe('');
  });

  it('fn 안에서 세션 수준으로 컨텍스트를 바꿔도 다음 트랜잭션에 남지 않는다', async () => {
    await withTenantTx(pool, { kind: 'SYSTEM', academyId: A }, async (c) => {
      await c.query(`SELECT set_config('app.academy_id', $1, false)`, [B]); // is_local=false (잘못된 사용 가정)
    });
    const n = await pool.query('SELECT count(*)::int AS n FROM students');
    expect(n.rows[0].n).toBe(0);
    const b = await withTenantTx(
      pool,
      { kind: 'SYSTEM', academyId: B },
      async (c) => (await c.query('SELECT count(*)::int AS n FROM students')).rows[0].n,
    );
    expect(b).toBe(1);
  });

  it('A 컨텍스트에서 B 학원 행을 만들거나 읽을 수 없다', async () => {
    await expect(
      withTenantTx(pool, { kind: 'SYSTEM', academyId: A }, (c) =>
        c.query(`INSERT INTO students (academy_id, display_name) VALUES ($1, '침입')`, [B]),
      ),
    ).rejects.toThrow(/row-level security/);
    const seen = await withTenantTx(
      pool,
      { kind: 'SYSTEM', academyId: A },
      async (c) =>
        (await c.query('SELECT count(*)::int AS n FROM students WHERE academy_id = $1', [B]))
          .rows[0].n,
    );
    expect(seen).toBe(0);
  });

  it('fn이 실패하면 롤백되고 연결은 깨끗하게 반환된다', async () => {
    await expect(
      withTenantTx(pool, { kind: 'SYSTEM', academyId: A }, async (c) => {
        await c.query(`INSERT INTO students (academy_id, display_name) VALUES ($1, '임시')`, [A]);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    const n = await withTenantTx(
      pool,
      { kind: 'SYSTEM', academyId: A },
      async (c) => (await c.query('SELECT count(*)::int AS n FROM students')).rows[0].n,
    );
    expect(n).toBe(1);
  });

  it('AUTH 컨텍스트는 학원 소유 테이블을 열지 않는다', async () => {
    const n = await withTenantTx(
      pool,
      { kind: 'AUTH' },
      async (c) => (await c.query('SELECT count(*)::int AS n FROM students')).rows[0].n,
    );
    expect(n).toBe(0);
  });
});
