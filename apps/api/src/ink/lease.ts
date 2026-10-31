import type { PoolClient } from 'pg';
import type { LeaseDto } from '@chakchak/contracts';
import { AppError } from '../errors.js';
import type { ActorPrincipal } from './apply.js';

/**
 * 레이어 작성 lease (INK-06, 04 §4). 한 레이어는 한 번에 한 기기(세션)만 쓴다.
 *  - 쓰기(op 적용)마다 보유자가 갱신한다. TTL이 지나면 누구나 가져갈 수 있다.
 *  - 다른 기기의 유효한 lease가 있으면 쓰기는 409 WRITE_LEASE_REQUIRED. 조용히 덮어쓰지 않는다.
 *  - 명시적 인계(takeover)로만 넘겨받는다. 보유자가 바뀌면 lease ID가 바뀌어 이전 기기가 알 수 있다.
 * 교사(MEMBER)는 로그인 세션, 학생은 기기 세션이 ‘기기’ 단위다. 같은 브라우저의 새로고침은 같은 세션이다.
 */
export const LEASE_TTL_MS = 90_000;

export interface LeaseRow {
  id: string;
  document_id: string;
  layer_id: string;
  holder_kind: 'MEMBER' | 'STUDENT';
  holder_session_id: string;
  holder_label: string;
  device_id: string | null;
  expires_at: Date;
  revision: string;
}

interface Holder {
  kind: 'MEMBER' | 'STUDENT';
  sessionId: string;
  label: string;
  deviceId: string | null;
}

export function holderOf(p: ActorPrincipal): Holder {
  return p.kind === 'MEMBER'
    ? { kind: 'MEMBER', sessionId: p.sessionId, label: p.displayName, deviceId: null }
    : { kind: 'STUDENT', sessionId: p.deviceSessionId, label: p.deviceName, deviceId: p.deviceId };
}

export function isLeaseMine(row: LeaseRow, p: ActorPrincipal): boolean {
  const h = holderOf(p);
  return row.holder_kind === h.kind && row.holder_session_id === h.sessionId;
}

export function isLeaseActive(row: LeaseRow, now = Date.now()): boolean {
  return row.expires_at.getTime() > now;
}

export async function loadLease(
  client: PoolClient,
  documentId: string,
  layerId: string,
  lock = false,
): Promise<LeaseRow | null> {
  const r = await client.query<LeaseRow>(
    `SELECT id, document_id, layer_id, holder_kind, holder_session_id, holder_label, device_id, expires_at, revision
       FROM document_write_leases WHERE document_id = $1 AND layer_id = $2${lock ? ' FOR UPDATE' : ''}`,
    [documentId, layerId],
  );
  return r.rows[0] ?? null;
}

export function leaseDto(row: LeaseRow, p: ActorPrincipal): LeaseDto {
  return {
    layerId: row.layer_id,
    leaseId: row.id,
    heldByMe: isLeaseMine(row, p),
    holderLabel: row.holder_label,
    expiresAt: row.expires_at.toISOString(),
  };
}

export function leaseHeldError(row: LeaseRow): AppError {
  return new AppError(
    'WRITE_LEASE_REQUIRED',
    `다른 기기(${row.holder_label})에서 작성 중입니다. 이 기기에서 이어 쓰려면 인계받으세요.`,
    {
      details: {
        layerId: row.layer_id,
        leaseId: row.id,
        holderLabel: row.holder_label,
        expiresAt: row.expires_at.toISOString(),
      },
    },
  );
}

export interface AcquireResult {
  row: LeaseRow;
  /** 보유자가 바뀌었다(새로 생김·만료된 것을 가져옴·인계). 구독자에게 알린다 */
  changed: boolean;
  /** 다른 기기의 유효한 lease를 가져왔다 */
  tookOver: boolean;
  previousHolderLabel: string | null;
}

/**
 * lease를 얻거나 갱신한다. 호출자는 쓰기 권한 검사를 먼저 마쳐야 한다.
 * 다른 기기의 유효한 lease가 있고 takeover가 아니면 409.
 */
export async function acquireLease(
  client: PoolClient,
  p: ActorPrincipal,
  documentId: string,
  layerId: string,
  opts: { takeover: boolean },
): Promise<AcquireResult> {
  const h = holderOf(p);
  const cur = await loadLease(client, documentId, layerId, true);
  let tookOver = false;
  let previousHolderLabel: string | null = null;
  if (cur && !isLeaseMine(cur, p)) {
    if (isLeaseActive(cur)) {
      if (!opts.takeover) throw leaseHeldError(cur);
      tookOver = true;
    }
    previousHolderLabel = cur.holder_label;
  }
  const changed = !cur || !isLeaseMine(cur, p);
  const r = await client.query<LeaseRow>(
    `INSERT INTO document_write_leases (academy_id, document_id, layer_id, holder_kind, holder_session_id, holder_label, device_id, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, now() + ($8::int * interval '1 millisecond'))
     ON CONFLICT (document_id, layer_id) DO UPDATE SET
       id = CASE WHEN document_write_leases.holder_kind = EXCLUDED.holder_kind
                  AND document_write_leases.holder_session_id = EXCLUDED.holder_session_id
                 THEN document_write_leases.id ELSE gen_random_uuid() END,
       holder_kind = EXCLUDED.holder_kind,
       holder_session_id = EXCLUDED.holder_session_id,
       holder_label = EXCLUDED.holder_label,
       device_id = EXCLUDED.device_id,
       acquired_at = CASE WHEN document_write_leases.holder_kind = EXCLUDED.holder_kind
                           AND document_write_leases.holder_session_id = EXCLUDED.holder_session_id
                          THEN document_write_leases.acquired_at ELSE now() END,
       renewed_at = now(),
       expires_at = EXCLUDED.expires_at,
       revision = document_write_leases.revision + 1
     RETURNING id, document_id, layer_id, holder_kind, holder_session_id, holder_label, device_id, expires_at, revision`,
    [p.academyId, documentId, layerId, h.kind, h.sessionId, h.label, h.deviceId, LEASE_TTL_MS],
  );
  return { row: r.rows[0]!, changed, tookOver, previousHolderLabel };
}

/** 자기 lease만 놓는다. 다른 기기의 것은 건드리지 않는다. */
export async function releaseLease(
  client: PoolClient,
  p: ActorPrincipal,
  documentId: string,
  layerId: string,
): Promise<boolean> {
  const h = holderOf(p);
  const r = await client.query(
    `DELETE FROM document_write_leases WHERE document_id = $1 AND layer_id = $2 AND holder_kind = $3 AND holder_session_id = $4`,
    [documentId, layerId, h.kind, h.sessionId],
  );
  return (r.rowCount ?? 0) > 0;
}

/** 기기 할당이 풀리면(아웃·재배정) 그 기기가 들고 있던 lease는 의미가 없다. 새 기기가 바로 쓸 수 있게 지운다. */
export async function releaseLeasesOfDevice(client: PoolClient, deviceId: string): Promise<number> {
  const r = await client.query(`DELETE FROM document_write_leases WHERE device_id = $1`, [
    deviceId,
  ]);
  return r.rowCount ?? 0;
}
