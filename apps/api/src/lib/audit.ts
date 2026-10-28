import type { PoolClient } from 'pg';

/** 감사 이벤트. 사용자 자료 본문(획·이미지)은 넣지 않고 ID·상태만 남긴다. */
export async function audit(
  client: PoolClient,
  e: {
    academyId: string;
    actorKind: 'MEMBER' | 'STUDENT' | 'SYSTEM';
    actorId?: string | null;
    action: string;
    targetType: string;
    targetId?: string | null;
    beforeRevision?: number | null;
    afterRevision?: number | null;
    payload?: Record<string, unknown>;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO audit_events (academy_id, actor_kind, actor_id, action, target_type, target_id, before_revision, after_revision, payload)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      e.academyId,
      e.actorKind,
      e.actorId ?? null,
      e.action,
      e.targetType,
      e.targetId ?? null,
      e.beforeRevision ?? null,
      e.afterRevision ?? null,
      e.payload ? JSON.stringify(e.payload) : null,
    ],
  );
}
