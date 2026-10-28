/**
 * 시도(attempt)와 학생 필기 문서 생성. 시도마다 ink 문서(purpose ATTEMPT) + STUDENT 레이어 하나.
 * 이전 시도의 획은 지우지 않고 보존한다(02 §4). 이어서 풀기는 이전 op를 새 문서로 복사한다.
 */
export interface Queryable {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: R[]; rowCount: number | null }>;
}

export interface AttemptRefs {
  attemptId: string;
  attemptNo: number;
  inkDocumentId: string;
  layerId: string;
}

export async function createAttempt(
  db: Queryable,
  input: {
    academyId: string;
    unitExecutionId: string;
    studentId: string;
    attemptNo: number;
    logicalWidth: number;
    logicalHeight: number;
    backgroundAssetId: string | null;
    /** 이어서 풀기: 이 문서의 op를 복사한다 */
    copyFromDocumentId?: string | null;
  },
): Promise<AttemptRefs> {
  const d = await db.query<{ id: string }>(
    `INSERT INTO ink_documents (academy_id, purpose, logical_width, logical_height, background_asset_id)
     VALUES ($1, 'ATTEMPT', $2, $3, $4) RETURNING id`,
    [input.academyId, input.logicalWidth, input.logicalHeight, input.backgroundAssetId],
  );
  const inkDocumentId = d.rows[0]!.id;
  const l = await db.query<{ id: string }>(
    `INSERT INTO ink_layers (academy_id, document_id, layer_kind, owner_student_id)
     VALUES ($1, $2, 'STUDENT', $3) RETURNING id`,
    [input.academyId, inkDocumentId, input.studentId],
  );
  const layerId = l.rows[0]!.id;
  if (input.copyFromDocumentId) {
    // 이전 문서의 학생 레이어 op만 순서 그대로 복사. 교사 첨삭 레이어는 이전 시도에 남는다.
    await db.query(
      `INSERT INTO ink_operations (academy_id, document_id, server_seq, layer_id, operation_id, client_id, client_seq, operation_type, stroke_id, chunk_index, payload)
       SELECT o.academy_id, $2, row_number() OVER (ORDER BY o.server_seq), $3, o.operation_id, o.client_id, o.client_seq,
              o.operation_type, o.stroke_id, o.chunk_index, o.payload
         FROM ink_operations o JOIN ink_layers l ON l.id = o.layer_id
        WHERE o.document_id = $1 AND l.layer_kind = 'STUDENT'`,
      [input.copyFromDocumentId, inkDocumentId, layerId],
    );
    await db.query(
      `UPDATE ink_documents SET latest_seq = (SELECT COALESCE(max(server_seq), 0) FROM ink_operations WHERE document_id = $1) WHERE id = $1`,
      [inkDocumentId],
    );
  }
  const a = await db.query<{ id: string }>(
    `INSERT INTO attempts (academy_id, unit_execution_id, attempt_no, ink_document_id) VALUES ($1, $2, $3, $4) RETURNING id`,
    [input.academyId, input.unitExecutionId, input.attemptNo, inkDocumentId],
  );
  await db.query(`UPDATE unit_executions SET current_attempt_id = $2 WHERE id = $1`, [
    input.unitExecutionId,
    a.rows[0]!.id,
  ]);
  return { attemptId: a.rows[0]!.id, attemptNo: input.attemptNo, inkDocumentId, layerId };
}

/**
 * 현재 시도가 없거나(이전 시드) 필기 문서가 없는 수행을 보정한다. 있으면 그대로 돌려준다.
 */
export async function ensureCurrentAttempt(
  db: Queryable,
  input: {
    academyId: string;
    unitExecutionId: string;
    studentId: string;
    logicalWidth: number;
    logicalHeight: number;
    backgroundAssetId: string | null;
  },
): Promise<AttemptRefs> {
  const cur = await db.query<{
    id: string;
    attempt_no: number;
    ink_document_id: string | null;
    layer_id: string | null;
  }>(
    `SELECT a.id, a.attempt_no, a.ink_document_id,
            (SELECT l.id FROM ink_layers l WHERE l.document_id = a.ink_document_id AND l.layer_kind = 'STUDENT' LIMIT 1) AS layer_id
       FROM unit_executions ue JOIN attempts a ON a.id = ue.current_attempt_id
      WHERE ue.id = $1`,
    [input.unitExecutionId],
  );
  const row = cur.rows[0];
  if (row?.ink_document_id && row.layer_id) {
    return {
      attemptId: row.id,
      attemptNo: row.attempt_no,
      inkDocumentId: row.ink_document_id,
      layerId: row.layer_id,
    };
  }
  if (row) {
    // 시도는 있으나 문서가 없음: 문서만 만들어 연결
    const d = await db.query<{ id: string }>(
      `INSERT INTO ink_documents (academy_id, purpose, logical_width, logical_height, background_asset_id)
       VALUES ($1, 'ATTEMPT', $2, $3, $4) RETURNING id`,
      [input.academyId, input.logicalWidth, input.logicalHeight, input.backgroundAssetId],
    );
    const l = await db.query<{ id: string }>(
      `INSERT INTO ink_layers (academy_id, document_id, layer_kind, owner_student_id) VALUES ($1, $2, 'STUDENT', $3) RETURNING id`,
      [input.academyId, d.rows[0]!.id, input.studentId],
    );
    await db.query(`UPDATE attempts SET ink_document_id = $2 WHERE id = $1`, [
      row.id,
      d.rows[0]!.id,
    ]);
    return {
      attemptId: row.id,
      attemptNo: row.attempt_no,
      inkDocumentId: d.rows[0]!.id,
      layerId: l.rows[0]!.id,
    };
  }
  const n = await db.query<{ n: number }>(
    `SELECT COALESCE(max(attempt_no), 0)::int + 1 AS n FROM attempts WHERE unit_execution_id = $1`,
    [input.unitExecutionId],
  );
  return createAttempt(db, { ...input, attemptNo: n.rows[0]!.n });
}
