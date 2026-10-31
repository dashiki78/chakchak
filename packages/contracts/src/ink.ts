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
  /** 이 쓰기로 보유·갱신된 작성 lease (INK-06). 클라이언트는 이 ID로 자기 lease를 식별한다. */
  leaseId: string | null;
  leaseExpiresAt: string | null;
}

export type ServerInkOperation = InkOperation & { serverSeq: number; layerId: string };

export const InkLayerKind = z.enum(['STUDENT', 'TEACHER', 'ANSWER']);
export type InkLayerKind = z.infer<typeof InkLayerKind>;

/**
 * 레이어 작성 lease (INK-06, 04 §4). 한 레이어는 한 번에 한 기기(세션)만 쓴다.
 * 쓰기마다 갱신되고 TTL이 지나면 소멸한다. 다른 기기는 읽기 전용이며 명시적 인계로만 넘겨받는다.
 */
export interface LeaseDto {
  layerId: string;
  leaseId: string;
  /** 지금 요청한 세션이 보유자인가 */
  heldByMe: boolean;
  /** 보유 기기·사용자 표시 이름 (학생: 태블릿 이름, 교사: 이름) */
  holderLabel: string;
  expiresAt: string;
}

export const AcquireLeaseRequest = z.object({
  layerId: z.uuid(),
  /** true면 다른 기기의 유효한 lease를 가져온다. 기본 false → 409 WRITE_LEASE_REQUIRED */
  takeover: z.boolean().default(false),
});
export type AcquireLeaseRequest = z.infer<typeof AcquireLeaseRequest>;

export interface AcquireLeaseResponse {
  lease: LeaseDto;
  /** 다른 기기의 유효한 lease를 가져왔는가 */
  tookOver: boolean;
  previousHolderLabel: string | null;
}

export const ReleaseLeaseRequest = z.object({ layerId: z.uuid() });
export type ReleaseLeaseRequest = z.infer<typeof ReleaseLeaseRequest>;

/** 교사 첨삭 레이어 만들기 (ATTEMPT 문서, 교사 1명당 하나). 이미 있으면 그대로 돌려준다. */
export const CreateLayerRequest = z.object({ kind: z.literal('TEACHER') });
export type CreateLayerRequest = z.infer<typeof CreateLayerRequest>;

export interface InkLayerDto {
  id: string;
  kind: InkLayerKind;
  /** 교사 첨삭 레이어의 작성자 표시 이름 */
  ownerName: string | null;
}

export interface InkSnapshotResponse {
  documentId: string;
  purpose: 'ANSWER' | 'ATTEMPT';
  logicalWidth: number;
  logicalHeight: number;
  backgroundAssetId: string | null;
  latestSeq: number;
  /** 쓰기 가능 여부. 게시된 정답 문서는 false. */
  writable: boolean;
  /** 지금 요청한 사용자가 쓸 레이어. 교사가 아직 첨삭 레이어를 만들지 않았으면 null. */
  writableLayerId: string | null;
  /** writableLayerId의 현재 유효한 lease. 없으면 null */
  lease: LeaseDto | null;
  layers: InkLayerDto[];
  operations: ServerInkOperation[];
}
