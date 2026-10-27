/**
 * 마이그레이션 러너. chakchak_migrator(스키마 소유자) 접속 문자열로만 실행한다.
 *   pnpm db:migrate        → up (전부)
 *   pnpm db:migrate:down   → down (마지막 1개)
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runner } from 'node-pg-migrate';

const direction = process.argv[2] === 'down' ? 'down' : 'up';
const databaseUrl = process.env.DATABASE_URL_MIGRATOR;
if (!databaseUrl) {
  console.error('DATABASE_URL_MIGRATOR가 설정되지 않았습니다 (.env.example 참고).');
  process.exit(1);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.resolve(here, '../../../../db/migrations');

const ran = await runner({
  databaseUrl,
  dir,
  direction,
  migrationsTable: 'pgmigrations',
  count: direction === 'up' ? Infinity : 1,
  checkOrder: true,
  verbose: false,
  log: (msg) => console.log(msg),
});
console.log(`${direction}: ${ran.length}개 마이그레이션 적용 (${dir})`);
