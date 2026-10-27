import type { Pool, PoolClient } from 'pg';

/**
 * 요청의 DB 접근 컨텍스트. RLS 정책(0001_init.sql §8)이 이 값을 읽는다.
 *  - MEMBER/STUDENT/SYSTEM: 특정 학원 범위. academy_id가 일치하는 행만 보인다.
 *  - AUTH: 로그인·세션 확인·학생 토큰 교환 전용. 인증 테이블만 열리고 학원 소유 테이블은 닫힌다.
 */
export type TenantContext =
  | { kind: 'MEMBER'; academyId: string; actorId: string }
  | { kind: 'STUDENT'; academyId: string; actorId: string }
  | { kind: 'SYSTEM'; academyId: string }
  | { kind: 'AUTH' };

const SETTINGS = ['app.academy_id', 'app.actor_kind', 'app.actor_id'] as const;

function settingValues(ctx: TenantContext): [string, string, string] {
  switch (ctx.kind) {
    case 'AUTH':
      return ['', 'AUTH', ''];
    case 'SYSTEM':
      return [ctx.academyId, 'SYSTEM', ''];
    case 'MEMBER':
    case 'STUDENT':
      return [ctx.academyId, ctx.kind, ctx.actorId];
  }
}

/**
 * 트랜잭션 하나 안에서 tenant 컨텍스트를 설정하고 fn을 실행한다.
 * set_config(..., is_local=true)는 COMMIT/ROLLBACK 시 자동 해제되므로 풀 재사용 시 다음 요청에 남지 않는다.
 * 추가 방어로 checkout 직후 세션 수준 설정을 RESET한다.
 */
export async function withTenantTx<T>(
  pool: Pool,
  ctx: TenantContext,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let began = false;
  try {
    await client.query(SETTINGS.map((s) => `RESET ${s}`).join('; '));
    await client.query('BEGIN');
    began = true;
    const [academyId, actorKind, actorId] = settingValues(ctx);
    await client.query(
      'SELECT set_config($1, $2, true), set_config($3, $4, true), set_config($5, $6, true)',
      [SETTINGS[0], academyId, SETTINGS[1], actorKind, SETTINGS[2], actorId],
    );
    const result = await fn(client);
    await client.query('COMMIT');
    began = false;
    return result;
  } catch (err) {
    if (began) await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    // fn이 세션 수준(is_local=false)으로 설정을 바꿨더라도 풀에 돌려주기 전에 지운다.
    // RESET이 실패한 연결은 풀에서 폐기한다.
    try {
      await client.query(SETTINGS.map((s) => `RESET ${s}`).join('; '));
      client.release();
    } catch (resetErr) {
      client.release(resetErr instanceof Error ? resetErr : new Error(String(resetErr)));
    }
  }
}
