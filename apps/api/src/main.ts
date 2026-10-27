import { loadEnv } from './config/env.js';
import { createPool } from './db/pool.js';
import { buildApp } from './app.js';

const env = loadEnv();
const pool = createPool(env.DATABASE_URL_APP);
const app = await buildApp({ env, pool });

const shutdown = async (signal: string) => {
  app.log.info({ signal }, '종료 중');
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

await app.listen({ port: env.API_PORT, host: env.API_HOST });
