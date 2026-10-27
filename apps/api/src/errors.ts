import { ErrorCode } from '@chakchak/contracts';

const STATUS: Record<ErrorCode, number> = {
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  VALIDATION_FAILED: 400,
  IDEMPOTENCY_CONFLICT: 409,
  REVISION_CONFLICT: 409,
  INVALID_TRANSITION: 409,
  ANSWER_NOT_AVAILABLE: 403,
  FILE_NOT_READY: 409,
  NO_ELIGIBLE_FALLBACK: 409,
  WRITE_LEASE_REQUIRED: 409,
  PAYLOAD_TOO_LARGE: 413,
  INTERNAL: 500,
};

/** 06 §1 계약을 따르는 도메인 오류. 메시지는 한국어, 사용자에게 그대로 보여도 되는 문장만 쓴다. */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly retryable: boolean;
  readonly details: unknown;

  constructor(
    code: ErrorCode,
    message: string,
    opts: { retryable?: boolean; details?: unknown } = {},
  ) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = STATUS[code];
    this.retryable = opts.retryable ?? false;
    this.details = opts.details;
  }
}

export const errors = {
  unauthenticated: (msg = '로그인이 필요합니다.') => new AppError('UNAUTHENTICATED', msg),
  forbidden: (msg = '이 작업을 수행할 권한이 없습니다.') => new AppError('FORBIDDEN', msg),
  /** 존재 여부를 노출하지 않기 위해 타 학원 리소스도 NOT_FOUND로 응답한다 (06 §5-7). */
  notFound: (msg = '요청한 자료를 찾을 수 없습니다.') => new AppError('NOT_FOUND', msg),
  validation: (details: unknown, msg = '입력값이 올바르지 않습니다.') =>
    new AppError('VALIDATION_FAILED', msg, { details }),
};
