/** 06 §1의 오류 코드. 서버·클라이언트가 같은 목록을 공유한다. */
export const ErrorCode = {
  UNAUTHENTICATED: 'UNAUTHENTICATED',
  FORBIDDEN: 'FORBIDDEN',
  NOT_FOUND: 'NOT_FOUND',
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  REVISION_CONFLICT: 'REVISION_CONFLICT',
  INVALID_TRANSITION: 'INVALID_TRANSITION',
  ANSWER_NOT_AVAILABLE: 'ANSWER_NOT_AVAILABLE',
  FILE_NOT_READY: 'FILE_NOT_READY',
  NO_ELIGIBLE_FALLBACK: 'NO_ELIGIBLE_FALLBACK',
  WRITE_LEASE_REQUIRED: 'WRITE_LEASE_REQUIRED',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  INTERNAL: 'INTERNAL',
} as const;
export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

/** 실패 응답 본문. 학생에게 stack trace를 노출하지 않는다. */
export interface ApiErrorBody {
  code: ErrorCode;
  message: string;
  requestId: string;
  retryable: boolean;
  details?: unknown;
}
