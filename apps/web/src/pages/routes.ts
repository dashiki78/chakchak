import type { Principal } from '../auth/AuthProvider';

export function homeFor(p: Principal): string {
  if (p.kind === 'STUDENT') return '/learn';
  return p.role === 'DIRECTOR' ? '/director/live' : '/teacher/materials';
}
