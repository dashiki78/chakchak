import { z } from 'zod';
import type { BlockKind, UnitKind } from './blocks.js';
import type { FallbackAssignmentStatus, FallbackKind } from './fallback.js';
import type { HelpRequestKind, HelpRequestStatus } from './help.js';
import type { SelfResult, TeacherResult, UnitExecutionStatus } from './learn.js';
import type { Attendance, BlockExecutionStatus, PlanStatus, SessionStatus } from './sessions.js';

/**
 * 원장 관제 (01 R07, 03 §9). 학원 전체 진행 수업 → 학생별 상세. 원장은 보기만 하고 학생 활동을 바꾸지 않는다.
 * 경보는 02 §8의 정의(요청 대기·재개입 초과·대체 장기화·종료 전 필수 확인)를 따르며 기준값은 조정 가능한 초기값이다 (07).
 */
export type DirectorAlertCode =
  | 'HELP_WAIT_LONG'
  | 'PROMISE_OVERDUE'
  | 'FALLBACK_LONG'
  | 'FALLBACK_REPEAT'
  | 'FALLBACK_EXHAUSTED'
  | 'RETURN_PENDING'
  | 'REVIEW_BEFORE_END'
  | 'NO_ACTIVITY'
  | 'CONNECTION_UNKNOWN';

export interface DirectorAlertDto {
  code: DirectorAlertCode;
  label: string;
  /** 경보와 관련된 초 (대기·초과·경과) */
  seconds: number | null;
}

export interface DirectorStudentDto {
  sessionStudentId: string;
  studentId: string;
  displayName: string;
  planStatus: PlanStatus;
  requiredGoal: string | null;
  /** 기기 연결 상태. UNKNOWN은 끊김·오래됨(회색)이며 무활동으로 산정하지 않는다 */
  connection: 'ONLINE' | 'UNKNOWN' | 'NO_DEVICE';
  deviceName: string | null;
  lastSeenAt: string | null;
  activity: {
    blockExecutionId: string;
    blockKind: BlockKind;
    blockTitle: string;
    unitLabel: string | null;
    unitStatus: UnitExecutionStatus | null;
    isFallback: boolean;
    /** 읽기 전용 drill-down용 (학생 풀이 문서, 정답 아님) */
    attempt: {
      inkDocumentId: string;
      logicalWidth: number;
      logicalHeight: number;
      backgroundAssetId: string | null;
    } | null;
  } | null;
  progress: { total: number; completed: number; deferred: number };
  /** 강사 확인을 기다리는 단위 수 (종료 전 필수 확인 남음) */
  awaitingReviewCount: number;
  helpWaiting: {
    id: string;
    kind: HelpRequestKind;
    status: HelpRequestStatus;
    label: string;
    waitingSeconds: number;
    overdueSeconds: number | null;
    promisedAt: string | null;
  } | null;
  intervention: { teacherName: string; startedAt: string } | null;
  fallback: {
    status: FallbackAssignmentStatus;
    kind: FallbackKind;
    elapsedSeconds: number;
    returnPending: boolean;
    blockTitle: string;
  } | null;
  fallbackCompletedCount: number;
  fallbackTotalSeconds: number;
  /** 마지막으로 확인된 학생 활동(획·명령·요청) 시각. 없으면 null */
  lastActivityAt: string | null;
  alerts: DirectorAlertDto[];
}

export interface DirectorSessionDto {
  id: string;
  className: string;
  teacherName: string;
  teacherMembershipId: string;
  localDate: string;
  startsAt: string;
  endsAt: string;
  durationMinutes: number;
  status: SessionStatus;
  /** 종료 예정까지 남은 분 (지났으면 음수) */
  minutesLeft: number;
  students: DirectorStudentDto[];
  alertCount: number;
  support: SupportRequestDto[];
}

export interface DirectorLiveResponse {
  sessions: DirectorSessionDto[];
  thresholds: {
    helpWaitSec: number;
    fallbackLongSec: number;
    fallbackRepeat: number;
    endSoonSec: number;
    staleSec: number;
  };
  serverTime: string;
}

/** 원장 → 강사 ‘지원 필요’ 표시와 강사의 확인 응답 (03 §9) */
export interface SupportRequestDto {
  id: string;
  sessionId: string;
  studentId: string | null;
  studentName: string | null;
  note: string | null;
  createdByName: string;
  createdAt: string;
  acknowledgedAt: string | null;
  acknowledgedByName: string | null;
  response: string | null;
  revision: number;
}

export const CreateSupportRequest = z.object({
  sessionId: z.uuid(),
  studentId: z.uuid().nullable().default(null),
  note: z.string().trim().max(500).nullable().default(null),
});
export type CreateSupportRequest = z.infer<typeof CreateSupportRequest>;

export const AcknowledgeSupportRequest = z.object({
  response: z.string().trim().max(500).nullable().default(null),
});
export type AcknowledgeSupportRequest = z.infer<typeof AcknowledgeSupportRequest>;

// ---------------------------------------------------------------------------
// 종료 보고 (01 R07, 07 REPORT-01)
// ---------------------------------------------------------------------------

export interface ReportUnitDto {
  unitExecutionId: string;
  label: string;
  unitKind: UnitKind;
  status: UnitExecutionStatus;
  teacherResult: TeacherResult;
  attempts: number;
  /** 현재 시도의 자가채점 */
  selfResult: SelfResult | null;
  /** 시도 중 ‘틀렸어요’ 횟수 */
  wrongCount: number;
}

export interface ReportBlockDto {
  blockExecutionId: string;
  kind: BlockKind;
  title: string;
  status: BlockExecutionStatus;
  isFallback: boolean;
  unitsTotal: number;
  unitsCompleted: number;
  units: ReportUnitDto[];
}

export interface SessionSummaryDto {
  completedRange: string | null;
  unresolvedNotes: string | null;
  rpmHomework: string | null;
  nextStart: string | null;
  finalizedAt: string | null;
  finalizedByName: string | null;
  revision: number;
}

export interface StudentReportDto {
  sessionStudentId: string;
  studentId: string;
  displayName: string;
  attendance: Attendance;
  planStatus: PlanStatus;
  requiredGoal: string | null;
  optionalGoal: string | null;
  blocks: ReportBlockDto[];
  totals: {
    blocks: number;
    blocksCompleted: number;
    blocksDeferred: number;
    units: number;
    unitsCompleted: number;
    wrongCount: number;
    passed: number;
    retry: number;
    deferred: number;
  };
  /** 미해결(OPEN/ACKNOWLEDGED/IN_SERVICE) 요청. 종료가 해결로 바꾸지 않는다 */
  unresolvedHelp: {
    id: string;
    kind: HelpRequestKind;
    status: HelpRequestStatus;
    label: string;
    requestedAt: string;
    waitingSeconds: number;
  }[];
  interventions: { count: number; seconds: number };
  fallback: { completed: number; paused: number; seconds: number };
  /** 서버가 제안하는 다음 시작점 (첫 미완료·이월 블록/단위). 강사가 고쳐 저장한다 */
  suggestedNextStart: string | null;
  summary: SessionSummaryDto | null;
}

export interface SessionReportResponse {
  session: {
    id: string;
    className: string;
    teacherName: string;
    localDate: string;
    startsAt: string;
    durationMinutes: number;
    status: SessionStatus;
  };
  students: StudentReportDto[];
  support: SupportRequestDto[];
  generatedAt: string;
}

export const UpdateSummaryRequest = z.object({
  expectedRevision: z.number().int().nonnegative(),
  completedRange: z.string().trim().max(1000).nullable().default(null),
  unresolvedNotes: z.string().trim().max(1000).nullable().default(null),
  rpmHomework: z.string().trim().max(1000).nullable().default(null),
  nextStart: z.string().trim().max(500).nullable().default(null),
  /** true면 확정 시각·확정자를 기록한다 (다시 저장하면 갱신) */
  finalize: z.boolean().default(false),
});
export type UpdateSummaryRequest = z.infer<typeof UpdateSummaryRequest>;
