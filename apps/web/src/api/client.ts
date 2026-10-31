import type { ApiErrorBody, ErrorCode } from '@chakchak/contracts';

/** 서버 오류 응답(06 §1)을 그대로 담는다. 화면은 message를 그대로 보여도 된다. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
    readonly requestId: string,
    readonly retryable: boolean,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export class NetworkError extends Error {
  constructor() {
    super('서버에 연결할 수 없습니다. 네트워크를 확인해 주세요.');
    this.name = 'NetworkError';
  }
}

const BASE = '/api/v1';

export async function api<T>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
  opts: { idempotencyKey?: string } = {},
): Promise<T> {
  const headers: Record<string, string> = { 'X-Requested-With': 'chakchak' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (opts.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey;

  let res: Response;
  try {
    res = await fetch(BASE + path, {
      method,
      headers,
      credentials: 'include',
      body: body === undefined ? null : JSON.stringify(body),
    });
  } catch {
    throw new NetworkError();
  }
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  // 프록시가 API에 닿지 못하면(서버 재시작 중 502/503/504) 본문이 JSON이 아니다. 네트워크 단절과 같이 재시도 대상으로 본다 (SYNC-04)
  if (res.status >= 502 && res.status <= 504) throw new NetworkError();
  if (!res.ok && json === null && text) throw new NetworkError();
  if (!res.ok) {
    const e = json as Partial<ApiErrorBody> | null;
    throw new ApiError(
      res.status,
      e?.code ?? 'INTERNAL',
      e?.message ?? '알 수 없는 오류가 발생했습니다.',
      e?.requestId ?? '',
      e?.retryable ?? false,
      e?.details,
    );
  }
  return json as T;
}
