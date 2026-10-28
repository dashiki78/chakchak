import { z } from 'zod';

/** 환경변수 스키마. 비밀값은 .env에서만 읽고 로그에 남기지 않는다. */
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  API_PORT: z.coerce.number().int().positive().default(3000),
  API_HOST: z.string().default('127.0.0.1'),
  WEB_ORIGIN: z.string().default('http://localhost:5173'),
  SESSION_SECRET: z.string().min(32, 'SESSION_SECRET은 32자 이상이어야 합니다'),
  DATABASE_URL_APP: z.string().url(),
  DATABASE_URL_MIGRATOR: z.string().url().optional(),
  S3_ENDPOINT: z.string().url(),
  /** 브라우저가 접근하는 저장소 주소(태블릿 접속 시 PC IP). 없으면 S3_ENDPOINT. */
  S3_PUBLIC_ENDPOINT: z.string().url().optional(),
  S3_REGION: z.string().default('us-east-1'),
  S3_BUCKET: z.string().min(1),
  S3_ACCESS_KEY: z.string().min(1),
  S3_SECRET_KEY: z.string().min(1),
});

export type Env = z.infer<typeof envSchema>;

let cached: Env | undefined;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  if (cached) return cached;
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n  ');
    throw new Error(`환경변수 설정이 올바르지 않습니다 (.env.example 참고):\n  ${issues}`);
  }
  cached = parsed.data;
  return cached;
}

export function allowedOrigins(env: Env): string[] {
  return env.WEB_ORIGIN.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}
