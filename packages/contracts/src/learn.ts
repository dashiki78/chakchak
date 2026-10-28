import { z } from 'zod';
import type { BlockKind, UnitKind } from './blocks.js';
import type { ServerInkOperation } from './ink.js';

/** 05 unit_executions.status */
export type UnitExecutionStatus =
  'READY' | 'SOLVING' | 'SELF_CHECK' | 'REVISING' | 'AWAITING_REVIEW' | 'COMPLETED';

export type SelfResult = 'CORRECT' | 'INCORRECT';
export type TeacherResult = 'PENDING' | 'PASSED' | 'RETRY' | 'DEFERRED';

export interface UnitPolicyDto {
  progression: 'SELF_PROCEED' | 'TEACHER_CHECK';
  wrong: 'ALLOW_REVISE' | 'WAIT_TEACHER';
  teacherCheck: 'NONE' | 'ON_WRONG' | 'ALWAYS';
}

/** 학생 자신의 현재 시도와 필기 포인터. 정답 문서 ID는 포함하지 않는다. */
export interface AttemptDto {
  id: string;
  attemptNo: number;
  inkDocumentId: string;
  layerId: string;
  selfResult: SelfResult | null;
  completionRequestedAt: string | null;
  answerRevealedAt: string | null;
}

export interface UnitExecutionDto {
  executionId: string;
  label: string;
  unitKind: UnitKind;
  logicalWidth: number;
  logicalHeight: number;
  /** 문제 이미지(크롭) asset. 학생은 이 asset만 access를 받을 수 있다. */
  backgroundAssetId: string | null;
  status: UnitExecutionStatus;
  teacherResult: TeacherResult;
  revision: number;
  policy: UnitPolicyDto;
  attempt: AttemptDto;
  /** 이전 시도 수 (현재 제외) */
  previousAttempts: number;
}

/** 학생 DTO. 정답 ID·원본 PDF URL을 포함하지 않는다 (06 §2). */
export interface CurrentActivityResponse {
  session: { id: string; localDate: string; status: 'SCHEDULED' | 'LIVE' | 'ENDED' } | null;
  activity: {
    blockExecutionId: string;
    blockKind: BlockKind;
    blockTitle: string;
    unit: UnitExecutionDto;
    position: { index: number; total: number };
  } | null;
  /** 오늘 배정 전체 (현재 위치 표시용). 학생이 다른 단위를 임의로 열 수 없으므로 식별자만 준다. */
  outline: { blockExecutionId: string; blockKind: BlockKind; blockTitle: string; status: string }[];
}

export interface UnitAnswerResponse {
  unitExecutionId: string;
  answerVersion: number;
  answerMode: 'HANDWRITTEN' | 'TEACHER_DIRECT';
  logicalWidth: number;
  logicalHeight: number;
  operations: ServerInkOperation[];
  revealedAt: string;
}

/** ‘다 풀었어요’. 클라이언트가 마지막으로 ACK 받은 server seq를 보내 서버 워터마크와 대조한다. */
export const CompleteUnitRequest = z.object({
  expectedRevision: z.number().int().nonnegative(),
  inkLatestSeq: z.number().int().nonnegative(),
});
export type CompleteUnitRequest = z.infer<typeof CompleteUnitRequest>;

export const SelfCheckRequest = z.object({
  expectedRevision: z.number().int().nonnegative(),
  result: z.enum(['CORRECT', 'INCORRECT']),
  /** 틀렸을 때 새 시도 방식: 이전 풀이 위에 이어서(CONTINUE) 또는 새 페이지(FRESH) */
  revise: z.enum(['CONTINUE', 'FRESH']).default('CONTINUE'),
});
export type SelfCheckRequest = z.infer<typeof SelfCheckRequest>;

export const TeacherReviewRequest = z.object({
  expectedRevision: z.number().int().nonnegative(),
  result: z.enum(['PASSED', 'RETRY', 'DEFERRED']),
});
export type TeacherReviewRequest = z.infer<typeof TeacherReviewRequest>;

/** 학생 명령 응답: 갱신된 단위 수행 */
export interface UnitCommandResponse {
  unit: UnitExecutionDto;
  /** 블록 전체가 끝났는지 (다음 활동으로 이동 안내용) */
  blockCompleted: boolean;
}
