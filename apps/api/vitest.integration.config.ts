import { defineConfig } from 'vitest/config';
// 통합 테스트: 실제 Postgres/RustFS(docker compose)에 chakchak_app 역할로 접속한다.
export default defineConfig({
  test: {
    include: ['test/integration/**/*.test.ts'],
    environment: 'node',
    setupFiles: ['test/helpers/load-env.ts'],
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 30_000,
  },
});
