import { z } from 'zod';
import type { BlockKind, UnitKind } from './blocks.js';

/**
 * 사전 대체학습 (02 §7). 강사가 미리 확인한 기학습 범위의 후보에서, 학생이 아직 보지 않은 문제 단위를 배정한다.
 * 원래 과제·질문은 그대로 두고(resumePointer) 강사 재개입 시 복귀한다.
 */
export type FallbackAssignmentStatus =
  'RESERVED' | 'ACTIVE' | 'COMPLETED' | 'PAUSED' | 'RETURNED' | 'CANCELED';
export type FallbackKind = 'NEW' | 'RESUME';

export const FallbackCandidateInput = z.object({
  blockVersionId: z.uuid(),
  /** 비우면 블록의 모든 단위 */
  selectedUnitIds: z.array(z.uuid()).max(100).nullable().default(null),
  /** 강사가 ‘이미 학습한 범위’임을 명시적으로 확인했는가. false면 저장은 되지만 배정에 쓰지 않는다 */
  teacherVerifiedPriorLearning: z.boolean(),
  rangeTag: z.string().trim().max(80).nullable().default(null),
});
export type FallbackCandidateInput = z.infer<typeof FallbackCandidateInput>;

export const UpdateFallbackPolicyRequest = z.object({
  expectedRevision: z.number().int().nonnegative(),
  autoEnabled: z.boolean(),
  candidates: z.array(FallbackCandidateInput).max(20),
});
export type UpdateFallbackPolicyRequest = z.infer<typeof UpdateFallbackPolicyRequest>;

export interface FallbackCandidateDto {
  id: string;
  priority: number;
  blockVersionId: string;
  kind: BlockKind;
  title: string;
  version: number;
  versionStatus: string;
  unitCount: number;
  selectedUnitIds: string[] | null;
  teacherVerifiedPriorLearning: boolean;
  rangeTag: string | null;
  /** 이 학생에게 아직 배정 가능한(미노출·미예약) 단위 수 */
  eligibleUnits: number;
}

export interface FallbackPolicyDto {
  id: string | null;
  planId: string;
  autoEnabled: boolean;
  trigger: 'ON_HELP_WAIT' | 'MANUAL_ONLY';
  revision: number;
  /** 마지막으로 후보가 소진돼 배정하지 못한 시각 (배정이 성공하면 비운다) */
  exhaustedAt: string | null;
  candidates: FallbackCandidateDto[];
}

export interface FallbackAssignmentDto {
  id: string;
  sessionStudentId: string;
  studentId: string;
  kind: FallbackKind;
  status: FallbackAssignmentStatus;
  blockExecutionId: string;
  unitExecutionId: string;
  blockTitle: string;
  unitLabel: string;
  unitKind: UnitKind;
  originHelpRequestId: string | null;
  originUnitExecutionId: string | null;
  originBlockExecutionId: string | null;
  resumesAssignmentId: string | null;
  createdBy: 'MEMBER' | 'SYSTEM';
  reservedAt: string;
  renderedAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  pausedAt: string | null;
  returnedAt: string | null;
  canceledAt: string | null;
  /** 복귀 명령이 보내졌지만 학생 기기가 아직 적용 확인을 보내지 않았다 (‘전달 대기’) */
  returnPending: boolean;
  returnCommandId: string | null;
  returnRequestedAt: string | null;
  returnAppliedAt: string | null;
  /** 배정 뒤 지난 초 (장기화 표시용) */
  elapsedSeconds: number;
  revision: number;
}

/** 강사의 수동 배정: 새 문제(NEW) 또는 중단한 대체 단위 이어 풀기(RESUME) */
export const CreateFallbackAssignmentRequest = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('NEW'), studentId: z.uuid() }),
  z.object({ mode: z.literal('RESUME'), studentId: z.uuid(), assignmentId: z.uuid() }),
]);
export type CreateFallbackAssignmentRequest = z.infer<typeof CreateFallbackAssignmentRequest>;

export const ReturnAppliedRequest = z.object({ commandId: z.uuid() });
export type ReturnAppliedRequest = z.infer<typeof ReturnAppliedRequest>;

/** 학생 화면의 대체학습 안내 (03 §7) */
export interface StudentFallbackDto {
  assignmentId: string;
  kind: FallbackKind;
  status: FallbackAssignmentStatus;
  /** 원래 질문·확인 요청 (유지됨) */
  originHelpRequestId: string | null;
  originBlockTitle: string | null;
  originUnitLabel: string | null;
  /** 강사가 복귀를 요청했고 아직 적용 전이면 commandId */
  returnCommandId: string | null;
  startedAt: string | null;
}

/** 라이브 카드의 대체학습 요약 */
export interface LiveFallbackDto {
  active: FallbackAssignmentDto | null;
  /** 이어 풀 수 있는 중단된 대체 단위 */
  paused: FallbackAssignmentDto[];
  autoEnabled: boolean;
  /** 아직 배정 가능한 새 단위 수 (확인된 후보 기준) */
  eligibleUnits: number;
  exhaustedAt: string | null;
  /** 오늘 완료한 대체 단위 수·누적 초 */
  completedCount: number;
  totalSeconds: number;
}
