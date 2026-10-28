import type { PoolClient } from 'pg';

/** 학습 이벤트(05 learning_events). 수업 보고·원장 관제(M6)의 원천. 획 본문은 넣지 않는다. */
export async function learningEvent(
  client: PoolClient,
  e: {
    academyId: string;
    sessionId: string;
    studentId: string | null;
    actorKind: 'MEMBER' | 'STUDENT' | 'SYSTEM';
    actorId?: string | null;
    type: string;
    payload?: Record<string, unknown>;
    idempotencyKey?: string | null;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO learning_events (academy_id, session_id, student_id, actor_kind, actor_id, type, payload, occurred_at, idempotency_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7, now(), $8)
     ON CONFLICT DO NOTHING`,
    [
      e.academyId,
      e.sessionId,
      e.studentId,
      e.actorKind,
      e.actorId ?? null,
      e.type,
      JSON.stringify(e.payload ?? {}),
      e.idempotencyKey ?? null,
    ],
  );
}
