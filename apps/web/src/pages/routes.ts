import type { Principal } from '../auth/AuthProvider';

export function homeFor(p: Principal): string {
  if (p.kind === 'STUDENT' || p.kind === 'DEVICE') return '/learn';
  return p.role === 'DIRECTOR' ? '/director/live' : '/teacher/materials';
}
