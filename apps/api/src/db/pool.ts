import pg from 'pg';

const { Pool } = pg;

/** 런타임 풀. 반드시 chakchak_app(비소유·NOBYPASSRLS) 접속 문자열을 쓴다. */
export function createPool(connectionString: string, max = 10): pg.Pool {
  const pool = new Pool({
    connectionString,
    max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    application_name: 'chakchak-api',
  });
  pool.on('error', (err) => {
    // idle 클라이언트 오류는 프로세스를 죽이지 않는다. 다음 checkout에서 새 연결을 만든다.
    console.error('[pg pool] idle client error', err.message);
  });
  return pool;
}

export type { Pool, PoolClient } from 'pg';
