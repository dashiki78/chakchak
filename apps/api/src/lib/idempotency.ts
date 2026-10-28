import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { FastifyRequest } from 'fastify';
import { AppError, errors } from '../errors.js';

export interface IdempotencyScope {
  academyId: string;
  actorKind: 'MEMBER' | 'STUDENT';
  actorId: string;
}

export interface CommandResult<T> {
  status: number;
  body: T;
}

/** 키 순서에 무관한 안정적 JSON 직렬화 → 요청 해시 */
export function stableHash(value: unknown): string {
  const norm = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(norm);
    if (v && typeof v === 'object') {
      return Object.fromEntries(
        Object.keys(v as Record<string, unknown>)
          .sort()
          .map((k) => [k, norm((v as Record<string, unknown>)[k])]),
      );
    }
    return v;
  };
  return createHash('sha256')
    .update(JSON.stringify(norm(value)))
    .digest('hex');
}

export function idempotencyKeyOf(req: FastifyRequest): string | undefined {
  const raw = req.headers['idempotency-key'];
  const key = Array.isArray(raw) ? raw[0] : raw;
  if (key === undefined) return undefined;
  if (key.length === 0 || key.length > 128)
    throw errors.validation(
      { header: 'Idempotency-Key' },
      'Idempotency-Key 길이가 올바르지 않습니다.',
    );
  return key;
}

/**
 * 06 §1: 동일 사용자·키·동일 본문은 같은 결과, 다른 본문은 409. 같은 트랜잭션 안에서 영수증과 효과를 함께 커밋한다.
 * 동시 재전송은 (actor, key) 단위 advisory lock으로 직렬화한다.
 */
export async function runIdempotent<T>(
  client: PoolClient,
  scope: IdempotencyScope,
  key: string | undefined,
  commandType: string,
  request: unknown,
  run: () => Promise<CommandResult<T>>,
): Promise<CommandResult<T> & { replayed: boolean }> {
  if (!key) return { ...(await run()), replayed: false };
  const requestHash = stableHash({ commandType, request });
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
    `${scope.actorKind}:${scope.actorId}:${key}`,
  ]);
  const existing = await client.query<{
    request_hash: string;
    status_code: number;
    response: T;
    command_type: string;
  }>(
    `SELECT request_hash, status_code, response, command_type FROM command_receipts
      WHERE academy_id = $1 AND actor_kind = $2 AND actor_id = $3 AND idempotency_key = $4`,
    [scope.academyId, scope.actorKind, scope.actorId, key],
  );
  const row = existing.rows[0];
  if (row) {
    if (row.request_hash !== requestHash || row.command_type !== commandType) {
      throw new AppError(
        'IDEMPOTENCY_CONFLICT',
        '같은 Idempotency-Key로 다른 요청이 이미 처리되었습니다.',
      );
    }
    return { status: row.status_code, body: row.response, replayed: true };
  }
  const result = await run();
  await client.query(
    `INSERT INTO command_receipts (academy_id, actor_kind, actor_id, idempotency_key, command_type, request_hash, status_code, response)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      scope.academyId,
      scope.actorKind,
      scope.actorId,
      key,
      commandType,
      requestHash,
      result.status,
      JSON.stringify(result.body),
    ],
  );
  return { ...result, replayed: false };
}
