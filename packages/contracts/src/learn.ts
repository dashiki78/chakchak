import { z } from 'zod';
import type { BlockKind, UnitKind, VideoSource } from './blocks.js';
import type { StudentFallbackDto } from './fallback.js';
import type { ServerInkOperation } from './ink.js';
import type { BlockExecutionStatus } from './sessions.js';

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

/** 학생의 현재 블록 활동. 문제 블록은 unit, 개념 설명은 concept, 동영상은 video를 채운다. */
export interface BlockActivityDto {
  blockExecutionId: string;
  blockKind: BlockKind;
  blockTitle: string;
  status: BlockExecutionStatus;
  revision: number;
  position: { index: number; total: number };
  unit: UnitExecutionDto | null;
  /** 독립 세트처럼 단위가 여러 개인 블록에서 현재 단위의 위치 */
  unitPosition: { index: number; total: number } | null;
  /** 개념 설명: 강사가 지도 시작·종료를 기록한다. 학생 클릭으로 완료되지 않는다 (02 §3) */
  concept: { studentNotes: string | null; startedAt: string | null } | null;
  /** 동영상: 마지막 재생 지점을 서버가 보관해 새로고침 시 복원한다 */
  video: {
    source: VideoSource;
    startSec: number;
    endSec: number | null;
    studentNotes: string | null;
    positionSec: number;
    positionSavedAt: string | null;
  } | null;
  /** 이 활동이 대체학습 배정이면 그 정보. 계획 항목이면 null (02 §7, 03 §7) */
  fallback: StudentFallbackDto | null;
}

/** 학생 DTO. 정답 ID·원본 PDF URL을 포함하지 않는다 (06 §2). */
export interface CurrentActivityResponse {
  session: { id: string; localDate: string; status: 'SCHEDULED' | 'LIVE' | 'ENDED' } | null;
  activity: BlockActivityDto | null;
  /** 오늘 배정 전체 (현재 위치 표시용). 학생이 다른 단위를 임의로 열 수 없으므로 식별자만 준다. */
  outline: {
    blockExecutionId: string;
    blockKind: BlockKind;
    blockTitle: string;
    status: string;
    /** 대체학습 수행이면 true (계획 순서 밖) */
    fallback?: boolean;
  }[];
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

/** 동영상 재생 위치 저장 (학생). 5초마다·일시정지·이탈 시 보낸다. */
export const VideoProgressRequest = z.object({
  positionSec: z.number().nonnegative().max(86_400),
  /** 재생 실패(소스 로드 불가)를 알린다. 완료로 처리하지 않는다 */
  playbackFailed: z.boolean().optional(),
});
export type VideoProgressRequest = z.infer<typeof VideoProgressRequest>;

export const VideoCompleteRequest = z.object({
  expectedRevision: z.number().int().nonnegative(),
  positionSec: z.number().nonnegative().max(86_400),
});
export type VideoCompleteRequest = z.infer<typeof VideoCompleteRequest>;

/** 강사의 블록 수행 명령 (개념 설명 시작/종료, 단위 없는 블록 완료 처리) */
export const BlockTeacherCommandRequest = z.object({
  expectedRevision: z.number().int().nonnegative(),
});
export type BlockTeacherCommandRequest = z.infer<typeof BlockTeacherCommandRequest>;

export interface BlockCommandResponse {
  blockExecutionId: string;
  status: BlockExecutionStatus;
  revision: number;
  startedAt: string | null;
  completedAt: string | null;
}
