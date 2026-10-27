import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';

const envPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../.env');
if (existsSync(envPath)) process.loadEnvFile(envPath);
process.env.NODE_ENV = 'test';
if (!process.env.DATABASE_URL_APP || !process.env.DATABASE_URL_MIGRATOR) {
  throw new Error(
    '통합 테스트에는 .env의 DATABASE_URL_APP, DATABASE_URL_MIGRATOR가 필요합니다. docker compose up -d 후 실행하세요.',
  );
}
