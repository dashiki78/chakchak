import type { InkOperation, InkPoint, StrokeStyle } from '@chakchak/contracts';

/** 렌더 가능한 획. operation을 순서대로 적용해 만든다. 원본 operation은 지우지 않는다(삭제는 플래그). */
export interface Stroke {
  id: string;
  layerId: string;
  style: StrokeStyle;
  points: InkPoint[];
  complete: boolean;
  deleted: boolean;
  /** 이 획을 만든 op의 순서(정렬용) */
  order: number;
}

export interface InkState {
  strokes: Map<string, Stroke>;
  /** 적용한 op 수. 순서 부여용 */
  applied: number;
}

export function createInkState(): InkState {
  return { strokes: new Map(), applied: 0 };
}

export type AppliedOp = InkOperation & { layerId: string };

/**
 * operation 하나를 상태에 적용한다. 알 수 없는 strokeId의 CHUNK/END/DELETE는 무시한다
 * (순서 역전·유실 시 snapshot 재조회로 복구, 예외로 화면을 멈추지 않는다).
 */
export function applyOperation(state: InkState, op: AppliedOp): InkState {
  state.applied += 1;
  switch (op.type) {
    case 'STROKE_ADD': {
      if (state.strokes.has(op.strokeId)) return state; // 중복 ADD 무시
      state.strokes.set(op.strokeId, {
        id: op.strokeId,
        layerId: op.layerId,
        style: op.payload.style,
        points: [...op.payload.points],
        complete: op.payload.complete,
        deleted: false,
        order: state.applied,
      });
      return state;
    }
    case 'STROKE_CHUNK': {
      const s = state.strokes.get(op.strokeId);
      if (!s || s.complete) return state;
      s.points.push(...op.payload.points);
      return state;
    }
    case 'STROKE_END': {
      const s = state.strokes.get(op.strokeId);
      if (!s) return state;
      if (op.payload.points.length) s.points.push(...op.payload.points);
      s.complete = true;
      return state;
    }
    case 'STROKE_DELETE': {
      const s = state.strokes.get(op.strokeId);
      if (s) s.deleted = true;
      return state;
    }
    case 'STROKE_RESTORE': {
      const s = state.strokes.get(op.strokeId);
      if (s) s.deleted = false;
      return state;
    }
  }
}

export function applyOperations(state: InkState, ops: Iterable<AppliedOp>): InkState {
  for (const op of ops) applyOperation(state, op);
  return state;
}

/** 그릴 획(삭제되지 않은 것)을 생성 순서대로. layerId를 주면 그 레이어만. */
export function visibleStrokes(state: InkState, layerId?: string): Stroke[] {
  const out: Stroke[] = [];
  for (const s of state.strokes.values()) {
    if (s.deleted) continue;
    if (layerId && s.layerId !== layerId) continue;
    out.push(s);
  }
  return out.sort((a, b) => a.order - b.order);
}

export function countVisible(state: InkState, layerId?: string): number {
  let n = 0;
  for (const s of state.strokes.values()) {
    if (!s.deleted && (!layerId || s.layerId === layerId)) n++;
  }
  return n;
}
