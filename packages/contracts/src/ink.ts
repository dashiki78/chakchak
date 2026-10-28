import { z } from 'zod';

/**
 * 필기 operation 계약 (06 §4). 좌표는 문서의 논리 좌표계(logicalWidth × logicalHeight)이며 화면 크기와 무관하다.
 * HTTP(M1)와 WebSocket(M4)이 같은 payload를 쓴다.
 */
export const InkPoint = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  /** 압력 0~1. 마우스는 생략. */
  p: z.number().min(0).max(1).optional(),
  /** 획 시작 기준 경과 ms. 재생·분석용, 렌더에는 쓰지 않는다. */
  t: z.number().int().nonnegative().optional(),
});
export type InkPoint = z.infer<typeof InkPoint>;

export const InkTool = z.enum(['PEN', 'HIGHLIGHTER']);
export type InkTool = z.infer<typeof InkTool>;

export const StrokeStyle = z.object({
  tool: InkTool,
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  /** 논리 좌표 단위 선 두께 */
  width: z.number().positive().max(200),
});
export type StrokeStyle = z.infer<typeof StrokeStyle>;

export const MAX_POINTS_PER_OP = 4000;
export const MAX_OPS_PER_REQUEST = 200;

const base = {
  operationId: z.uuid(),
  clientSeq: z.number().int().nonnegative(),
  strokeId: z.uuid(),
};

export const InkOperation = z.discriminatedUnion('type', [
  z.object({
    ...base,
    type: z.literal('STROKE_ADD'),
    payload: z.object({
      style: StrokeStyle,
      points: z.array(InkPoint).min(1).max(MAX_POINTS_PER_OP),
      /** true면 이 op 하나로 획이 끝난다(짧은 획). false면 CHUNK/END가 이어진다. */
      complete: z.boolean().default(true),
    }),
  }),
  z.object({
    ...base,
    type: z.literal('STROKE_CHUNK'),
    chunkIndex: z.number().int().positive(),
    payload: z.object({ points: z.array(InkPoint).min(1).max(MAX_POINTS_PER_OP) }),
  }),
  z.object({
    ...base,
    type: z.literal('STROKE_END'),
    payload: z.object({ points: z.array(InkPoint).max(MAX_POINTS_PER_OP).default([]) }),
  }),
  z.object({ ...base, type: z.literal('STROKE_DELETE'), payload: z.object({}).default({}) }),
  z.object({ ...base, type: z.literal('STROKE_RESTORE'), payload: z.object({}).default({}) }),
]);
export type InkOperation = z.infer<typeof InkOperation>;
export type InkOperationType = InkOperation['type'];

export const InkOperationsRequest = z.object({
  layerId: z.uuid(),
  clientId: z.uuid(),
  operations: z.array(InkOperation).min(1).max(MAX_OPS_PER_REQUEST),
});
export type InkOperationsRequest = z.infer<typeof InkOperationsRequest>;

export interface InkOperationsAck {
  /** 이번 요청에서 새로 영속된 operationId */
  accepted: string[];
  /** 이미 저장돼 있어 건너뛴 operationId (재전송) */
  duplicates: string[];
  serverSeq: number;
  committedAt: string;
}

export type ServerInkOperation = InkOperation & { serverSeq: number; layerId: string };

export const InkLayerKind = z.enum(['STUDENT', 'TEACHER', 'ANSWER']);
export type InkLayerKind = z.infer<typeof InkLayerKind>;

export interface InkSnapshotResponse {
  documentId: string;
  purpose: 'ANSWER' | 'ATTEMPT';
  logicalWidth: number;
  logicalHeight: number;
  backgroundAssetId: string | null;
  latestSeq: number;
  /** 쓰기 가능 여부. 게시된 정답 문서는 false. */
  writable: boolean;
  layers: { id: string; kind: InkLayerKind }[];
  operations: ServerInkOperation[];
}
