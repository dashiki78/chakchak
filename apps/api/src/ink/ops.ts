import type { PoolClient } from 'pg';
import type { InkOperation, ServerInkOperation } from '@chakchak/contracts';
import { applyOperations, countVisible, createInkState } from '@chakchak/ink';

interface OpRow {
  server_seq: string | number;
  layer_id: string;
  operation_id: string;
  client_seq: string | number;
  operation_type: InkOperation['type'];
  stroke_id: string;
  chunk_index: number | null;
  payload: unknown;
}

export function rowToOp(r: OpRow): ServerInkOperation {
  const base = {
    operationId: r.operation_id,
    clientSeq: Number(r.client_seq),
    strokeId: r.stroke_id,
    layerId: r.layer_id,
    serverSeq: Number(r.server_seq),
  };
  switch (r.operation_type) {
    case 'STROKE_ADD':
      return { ...base, type: 'STROKE_ADD', payload: r.payload as never };
    case 'STROKE_CHUNK':
      return {
        ...base,
        type: 'STROKE_CHUNK',
        chunkIndex: r.chunk_index ?? 1,
        payload: r.payload as never,
      };
    case 'STROKE_END':
      return { ...base, type: 'STROKE_END', payload: r.payload as never };
    case 'STROKE_DELETE':
      return { ...base, type: 'STROKE_DELETE', payload: {} };
    case 'STROKE_RESTORE':
      return { ...base, type: 'STROKE_RESTORE', payload: {} };
  }
}

/** 문서의 operation을 server_seq 순으로 읽는다. afterSeq 초과, uptoSeq 이하. */
export async function loadOps(
  client: PoolClient,
  documentId: string,
  range: { afterSeq?: number; uptoSeq?: number; layerId?: string } = {},
): Promise<ServerInkOperation[]> {
  const r = await client.query<OpRow>(
    `SELECT server_seq, layer_id, operation_id, client_seq, operation_type, stroke_id, chunk_index, payload
       FROM ink_operations
      WHERE document_id = $1 AND server_seq > $2 AND ($3::bigint IS NULL OR server_seq <= $3)
        AND ($4::uuid IS NULL OR layer_id = $4)
      ORDER BY server_seq`,
    [documentId, range.afterSeq ?? 0, range.uptoSeq ?? null, range.layerId ?? null],
  );
  return r.rows.map(rowToOp);
}

/** 삭제되지 않은 획이 하나라도 있는가 (정답 누락 검사·answer_keys 상태용) */
export function hasVisibleStrokes(ops: ServerInkOperation[]): boolean {
  const st = applyOperations(createInkState(), ops);
  return countVisible(st) > 0;
}
