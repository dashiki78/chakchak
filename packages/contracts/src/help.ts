import { z } from 'zod';
import type { BlockKind } from './blocks.js';

/** 02 §1 도움 요청 축 */
export type HelpRequestStatus = 'OPEN' | 'ACKNOWLEDGED' | 'IN_SERVICE' | 'RESOLVED' | 'CANCELED';
/** 막혀서 요청(HELP) / 확인·승인 요청(REVIEW). 행동 맥락에서 서버가 정한다 (02 §6) */
export type HelpRequestKind = 'HELP' | 'REVIEW';
export type InterventionResult = 'RESOLVED' | 'CONTINUE' | 'SWITCHED' | 'DEFERRED';

/** 학생의 한 번 누르기. 본문 없음. 현재 활동(블록·단위·시도·상태)을 서버가 자동으로 붙인다 (HELP-01). */
export const CreateHelpRequest = z.object({});
export type CreateHelpRequest = z.infer<typeof CreateHelpRequest>;

export const AcknowledgeHelpRequest = z.object({
  /** 재방문 약속(분). 생략하면 읽음만 기록 */
  promiseInMinutes: z.number().int().min(1).max(120).optional(),
});
export type AcknowledgeHelpRequest = z.infer<typeof AcknowledgeHelpRequest>;

export const ResolveHelpRequest = z.object({
  resolution: z.string().trim().max(200).optional(),
});
export type ResolveHelpRequest = z.infer<typeof ResolveHelpRequest>;

export const StartInterventionRequest = z.object({
  studentId: z.uuid(),
  /** 연결할 요청. 생략하면 그 학생의 활성 요청(있으면)에 연결한다 */
  helpRequestId: z.uuid().optional(),
});
export type StartInterventionRequest = z.infer<typeof StartInterventionRequest>;

export const EndInterventionRequest = z.object({
  result: z.enum(['RESOLVED', 'CONTINUE', 'DEFERRED']),
  note: z.string().trim().max(300).optional(),
});
export type EndInterventionRequest = z.infer<typeof EndInterventionRequest>;

export const HelpRequestListQuery = z.object({
  /** active(기본): OPEN·ACKNOWLEDGED·IN_SERVICE, all: 전부 */
  scope: z.enum(['active', 'all']).default('active'),
});
export type HelpRequestListQuery = z.infer<typeof HelpRequestListQuery>;

/** 요청 당시 맥락 스냅샷. 대체학습으로 활동이 바뀌어도 이 값은 바뀌지 않는다 (HELP-02). */
export interface HelpContextDto {
  blockKind: BlockKind;
  blockTitle: string;
  unitLabel: string | null;
  unitStatus: string | null;
  attemptNo: number | null;
  selfResult: string | null;
  unitPosition: { index: number; total: number } | null;
  blockPosition: { index: number; total: number } | null;
}

export interface HelpRequestDto {
  id: string;
  sessionId: string;
  studentId: string;
  studentName: string;
  blockExecutionId: string;
  unitExecutionId: string | null;
  attemptId: string | null;
  kind: HelpRequestKind;
  label: string;
  context: HelpContextDto;
  status: HelpRequestStatus;
  revision: number;
  requestedAt: string;
  acknowledgedAt: string | null;
  promisedAt: string | null;
  serviceStartedAt: string | null;
  resolvedAt: string | null;
  canceledAt: string | null;
  resolution: string | null;
  /** 02 §8: 요청부터 첫 실제 지도 시작(또는 취소)까지. 아직이면 지금까지 */
  waitingSeconds: number;
  /** promisedAt을 지났고 아직 지도가 시작되지 않았으면 초과 초 */
  overdueSeconds: number | null;
  /** 현재 이 요청을 지도 중인 강사 */
  servingTeacherName: string | null;
}

export interface InterventionDto {
  id: string;
  sessionId: string;
  studentId: string;
  studentName: string;
  teacherMembershipId: string;
  teacherName: string;
  helpRequestId: string | null;
  startedAt: string;
  endedAt: string | null;
  result: InterventionResult | null;
  note: string | null;
  /** 끝났으면 실제 길이, 진행 중이면 지금까지 */
  durationSeconds: number;
}

export interface StudentHelpStateResponse {
  /** 현재 수업의 활성 요청 (최대 몇 개, 보통 1개) */
  active: HelpRequestDto[];
  /** 강사가 지금 이 학생을 지도 중인지 */
  intervention: { id: string; teacherName: string; startedAt: string } | null;
}
