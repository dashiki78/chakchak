import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** 세션·학생 입장 토큰. 원문은 쿠키/강사 화면에만 전달하고 DB에는 sha256만 저장한다. */
export function generateToken(bytes = 32): { token: string; hash: string } {
  const token = randomBytes(bytes).toString('base64url');
  return { token, hash: hashToken(token) };
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}
