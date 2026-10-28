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

/** 기기 계정으로 로그인했지만 아직 학생이 할당되지 않은 태블릿 (대기 화면). */
export interface DevicePrincipal {
  kind: 'DEVICE';
  deviceSessionId: string;
  deviceId: string;
  deviceName: string;
  academyId: string;
}

/**
 * 학생이 할당된 태블릿. 학생은 스스로 로그인하지 않으며, 강사가 PC에서 인/아웃한다(ADR-006).
 * 할당이 해제되면 같은 기기 세션이 DevicePrincipal로 돌아간다.
 */
export interface StudentPrincipal {
  kind: 'STUDENT';
  deviceSessionId: string;
  deviceId: string;
  deviceName: string;
  assignmentId: string;
  studentId: string;
  academyId: string;
  displayName: string;
}

export type Principal = MemberPrincipal | DevicePrincipal | StudentPrincipal;

export function tenantOf(p: Principal): TenantContext {
  switch (p.kind) {
    case 'MEMBER':
      return { kind: 'MEMBER', academyId: p.academyId, actorId: p.membershipId };
    case 'STUDENT':
      return { kind: 'STUDENT', academyId: p.academyId, actorId: p.studentId };
    case 'DEVICE':
      return { kind: 'SYSTEM', academyId: p.academyId };
  }
}
