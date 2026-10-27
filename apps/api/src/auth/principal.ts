import type { TenantContext } from '../db/tenant.js';

export type MemberRole = 'DIRECTOR' | 'TEACHER';

export interface MemberPrincipal {
  kind: 'MEMBER';
  sessionId: string;
  userId: string;
  membershipId: string;
  academyId: string;
  role: MemberRole;
  displayName: string;
  email: string;
}

export interface StudentPrincipal {
  kind: 'STUDENT';
  accessSessionId: string;
  studentId: string;
  academyId: string;
  displayName: string;
  expiresAt: Date;
}

export type Principal = MemberPrincipal | StudentPrincipal;

export function tenantOf(p: Principal): TenantContext {
  return p.kind === 'MEMBER'
    ? { kind: 'MEMBER', academyId: p.academyId, actorId: p.membershipId }
    : { kind: 'STUDENT', academyId: p.academyId, actorId: p.studentId };
}
