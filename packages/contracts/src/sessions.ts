import { z } from 'zod';
import type { BlockKind, BlockVersionStatus } from './blocks.js';
import type { BlockActivityDto, UnitPolicyDto } from './learn.js';
import type { FallbackPolicyDto, LiveFallbackDto } from './fallback.js';
import type { SupportRequestDto } from './director.js';
import type { LiveDeviceDto } from './realtime.js';
import type { HelpRequestDto, InterventionDto } from './help.js';

/** 05 lesson_sessions.status */
export type SessionStatus = 'SCHEDULED' | 'LIVE' | 'ENDED';
export type Attendance = 'EXPECTED' | 'PRESENT' | 'ABSENT';
export type PlanStatus = 'DRAFT' | 'PUBLISHED';
export type BlockExecutionStatus = 'NOT_STARTED' | 'ACTIVE' | 'COMPLETED' | 'DEFERRED';

// ---------------------------------------------------------------------------
// 반·수업
// ---------------------------------------------------------------------------

export interface ClassDto {
  id: string;
  name: string;
  capacity: number | null;
  teachers: { membershipId: string; displayName: string }[];
  students: { id: string; displayName: string; grade: string | null }[];
}

/** 수업 만들기 (06 §2 POST /sessions). 날짜·시각은 학원 시간대(Asia/Seoul) 기준. */
export const CreateSessionRequest = z.object({
  classId: z.uuid(),
  /** YYYY-MM-DD */
  localDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '날짜 형식은 YYYY-MM-DD 입니다.'),
  /** HH:MM */
  startTime: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, '시각 형식은 HH:MM 입니다.')
    .default('19:00'),
  durationMinutes: z.number().int().min(10).max(600).default(120),
  /** 생략하면 반에 등록된 학생 전원 */
  studentIds: z.array(z.uuid()).max(12).optional(),
});
export type CreateSessionRequest = z.infer<typeof CreateSessionRequest>;

export const AddSessionStudentRequest = z.object({ studentId: z.uuid() });
export type AddSessionStudentRequest = z.infer<typeof AddSessionStudentRequest>;

export const SessionListQuery = z.object({
  /** YYYY-MM-DD 포함 범위. 기본: 오늘-14일 ~ 오늘+14일 */
  from: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  to: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
});
export type SessionListQuery = z.infer<typeof SessionListQuery>;

export interface SessionStudentSummaryDto {
  sessionStudentId: string;
  studentId: string;
  displayName: string;
  grade: string | null;
  attendance: Attendance;
  plan: {
    id: string;
    status: PlanStatus;
    blockCount: number;
    estimatedMinutes: number;
    publishedAt: string | null;
  };
  /** 게시 후 진행 (블록 수행 기준) */
  progress: { total: number; completed: number; active: number };
}

export interface SessionDto {
  id: string;
  classId: string;
  className: string;
  teacherMembershipId: string;
  teacherName: string;
  localDate: string;
  startsAt: string;
  durationMinutes: number;
  status: SessionStatus;
  revision: number;
  students: SessionStudentSummaryDto[];
}

export interface SessionListItemDto {
  id: string;
  classId: string;
  className: string;
  teacherName: string;
  localDate: string;
  startsAt: string;
  durationMinutes: number;
  status: SessionStatus;
  studentCount: number;
  publishedPlanCount: number;
}

// ---------------------------------------------------------------------------
// 학생별 수업계획
// ---------------------------------------------------------------------------

export const PlanPolicy = z.object({
  progression: z.enum(['SELF_PROCEED', 'TEACHER_CHECK']),
  wrong: z.enum(['ALLOW_REVISE', 'WAIT_TEACHER']),
  teacherCheck: z.enum(['NONE', 'ON_WRONG', 'ALWAYS']),
});

export const PlanBlockInput = z.object({
  /** 기존 plan_block이면 ID. 새 항목은 생략 */
  id: z.uuid().optional(),
  blockVersionId: z.uuid(),
  estimatedMinutes: z.number().int().min(0).max(600).nullable().optional(),
  policy: PlanPolicy.default({
    progression: 'SELF_PROCEED',
    wrong: 'ALLOW_REVISE',
    teacherCheck: 'NONE',
  }),
});
export type PlanBlockInput = z.infer<typeof PlanBlockInput>;

/**
 * 계획 전체 저장 (06 §2 PUT /plans/:id). blocks는 최종 순서 전체다.
 * 게시된 계획에서는 이미 시작한 항목(앞부분)이 그대로 있어야 하고, 그 뒤만 바꿀 수 있다 (06 §5-5).
 */
export const UpdatePlanRequest = z.object({
  expectedRevision: z.number().int().nonnegative(),
  feedbackManual: z.string().trim().max(2000).nullable().optional(),
  requiredGoal: z.string().trim().max(300).nullable().optional(),
  optionalGoal: z.string().trim().max(300).nullable().optional(),
  blocks: z.array(PlanBlockInput).max(40),
});
export type UpdatePlanRequest = z.infer<typeof UpdatePlanRequest>;

export const PublishPlanRequest = z.object({
  expectedRevision: z.number().int().nonnegative(),
});
export type PublishPlanRequest = z.infer<typeof PublishPlanRequest>;

/** PLAN-02: 지난 계획 복사. 블록 목록·목표만 복사하고 수행 기록은 복사하지 않는다. */
export const CopyPlanRequest = z.object({
  expectedRevision: z.number().int().nonnegative(),
  fromPlanId: z.uuid(),
});
export type CopyPlanRequest = z.infer<typeof CopyPlanRequest>;

export interface PlanBlockDto {
  id: string;
  ordinal: number;
  blockVersionId: string;
  templateId: string;
  kind: BlockKind;
  title: string;
  version: number;
  versionStatus: BlockVersionStatus;
  unitCount: number;
  thumbnailAssetId: string | null;
  estimatedMinutes: number | null;
  policy: UnitPolicyDto;
  /** 게시 전에는 null */
  execution: {
    id: string;
    status: BlockExecutionStatus;
    revision: number;
    startedAt: string | null;
    completedAt: string | null;
    unitsTotal: number;
    unitsCompleted: number;
  } | null;
  /** 이미 시작·완료된 항목(또는 그 앞). 순서·내용을 바꿀 수 없다 */
  locked: boolean;
  /** 같은 템플릿에 더 새로운 게시 버전이 있으면 그 ID */
  newerPublishedVersionId: string | null;
}

export interface StudentPlanDto {
  id: string;
  sessionId: string;
  sessionStudentId: string;
  studentId: string;
  studentName: string;
  status: PlanStatus;
  revision: number;
  publishedAt: string | null;
  feedbackManual: string | null;
  requiredGoal: string | null;
  optionalGoal: string | null;
  blocks: PlanBlockDto[];
  totalEstimatedMinutes: number;
  /** 수업 길이 (남는 시간 표시용) */
  sessionDurationMinutes: number;
  /** 대체학습 규칙·후보 (02 §7). 없으면 id null·후보 빈 목록 */
  fallback: FallbackPolicyDto;
}

/** 복사 후보: 같은 학생의 지난 계획 */
export interface PastPlanDto {
  planId: string;
  sessionId: string;
  localDate: string;
  className: string;
  status: PlanStatus;
  blockCount: number;
  blockTitles: string[];
}

/** 강사 라이브 카드 (03 §8). 학생 DTO와 같은 활동 정보에 기기·대기 상태를 더한다. */
export interface LiveStudentDto {
  sessionStudentId: string;
  studentId: string;
  displayName: string;
  grade: string | null;
  device: LiveDeviceDto | null;
  activity: BlockActivityDto | null;
  outline: {
    blockExecutionId: string;
    blockKind: string;
    blockTitle: string;
    status: string;
    /** 대체학습 수행 (계획 순서 밖) */
    fallback?: boolean;
  }[];
  planStatus: PlanStatus;
  /** 강사 확인을 기다리는 단위 수행 */
  awaitingReview: boolean;
  /** 활성 도움/확인 요청 (오래된 것부터) */
  helpRequests: HelpRequestDto[];
  /** 지금 이 학생을 지도 중인 구간 */
  intervention: InterventionDto | null;
  /** 오늘 이 학생에게 실제 지도한 누적 초 (끝난 구간 + 진행 중) */
  interventionSeconds: number;
  /** 오늘 지도 구간 수 */
  interventionCount: number;
  /** 대체학습 상태 (M5) */
  fallback: LiveFallbackDto;
}

export interface LiveSessionResponse {
  session: {
    id: string;
    localDate: string;
    status: SessionStatus;
    className: string;
    durationMinutes: number;
  };
  students: LiveStudentDto[];
  /** 요청 대기열 (활성, 오래된 것부터) */
  queue: HelpRequestDto[];
  /** 지금 로그인한 강사의 열린 지도 */
  myIntervention: InterventionDto | null;
  /** 지금 로그인한 강사가 PC에서 선택한 학생 (태블릿 첨삭 화면 공유용, 서버 메모리) */
  focus: SessionFocusDto | null;
  /** 원장의 ‘지원 필요’ 표시 (미확인 먼저) */
  support: SupportRequestDto[];
  serverTime: string;
}

export interface SessionFocusDto {
  studentId: string | null;
  at: string;
}

export const SetFocusRequest = z.object({ studentId: z.uuid().nullable() });
export type SetFocusRequest = z.infer<typeof SetFocusRequest>;
