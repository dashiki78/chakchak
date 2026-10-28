import { describe, expect, it } from 'vitest';
import type { StrokeStyle } from '@chakchak/contracts';
import { strokesHitBySegment } from './hit.js';
import { applyOperations, countVisible, createInkState, visibleStrokes } from './strokes.js';

const style: StrokeStyle = { tool: 'PEN', color: '#172b35', width: 3 };
const L = '11111111-1111-4111-8111-111111111111';
const S1 = '22222222-2222-4222-8222-222222222222';
const S2 = '33333333-3333-4333-8333-333333333333';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('ink reducer', () => {
  it('ADD → CHUNK → END 순서로 점이 쌓이고, 삭제/복원은 플래그만 바꾼다 (INK-02)', () => {
    const st = createInkState();
    applyOperations(st, [
      {
        type: 'STROKE_ADD',
        operationId: id(1),
        clientSeq: 1,
        strokeId: S1,
        layerId: L,
        payload: { style, points: [{ x: 0, y: 0 }], complete: false },
      },
      {
        type: 'STROKE_CHUNK',
        operationId: id(2),
        clientSeq: 2,
        strokeId: S1,
        chunkIndex: 1,
        layerId: L,
        payload: { points: [{ x: 10, y: 0 }] },
      },
      {
        type: 'STROKE_END',
        operationId: id(3),
        clientSeq: 3,
        strokeId: S1,
        layerId: L,
        payload: { points: [{ x: 20, y: 0 }] },
      },
    ]);
    const s = st.strokes.get(S1)!;
    expect(s.points).toHaveLength(3);
    expect(s.complete).toBe(true);
    applyOperations(st, [
      {
        type: 'STROKE_DELETE',
        operationId: id(4),
        clientSeq: 4,
        strokeId: S1,
        layerId: L,
        payload: {},
      },
    ]);
    expect(countVisible(st)).toBe(0);
    expect(st.strokes.size).toBe(1); // 원본 보존
    applyOperations(st, [
      {
        type: 'STROKE_RESTORE',
        operationId: id(5),
        clientSeq: 5,
        strokeId: S1,
        layerId: L,
        payload: {},
      },
    ]);
    expect(visibleStrokes(st).map((x) => x.id)).toEqual([S1]);
  });

  it('중복 ADD와 모르는 strokeId의 CHUNK는 무시한다 (재전송 안전)', () => {
    const st = createInkState();
    const add = {
      type: 'STROKE_ADD' as const,
      operationId: id(1),
      clientSeq: 1,
      strokeId: S1,
      layerId: L,
      payload: { style, points: [{ x: 0, y: 0 }], complete: true },
    };
    applyOperations(st, [add, add]);
    applyOperations(st, [
      {
        type: 'STROKE_CHUNK',
        operationId: id(9),
        clientSeq: 9,
        strokeId: S2,
        chunkIndex: 1,
        layerId: L,
        payload: { points: [{ x: 1, y: 1 }] },
      },
    ]);
    expect(st.strokes.size).toBe(1);
    expect(st.strokes.get(S1)!.points).toHaveLength(1);
  });

  it('지우개 경로에 닿는 획만 찾는다', () => {
    const st = createInkState();
    applyOperations(st, [
      {
        type: 'STROKE_ADD',
        operationId: id(1),
        clientSeq: 1,
        strokeId: S1,
        layerId: L,
        payload: {
          style,
          points: [
            { x: 0, y: 50 },
            { x: 100, y: 50 },
          ],
          complete: true,
        },
      },
      {
        type: 'STROKE_ADD',
        operationId: id(2),
        clientSeq: 2,
        strokeId: S2,
        layerId: L,
        payload: {
          style,
          points: [
            { x: 0, y: 200 },
            { x: 100, y: 200 },
          ],
          complete: true,
        },
      },
    ]);
    expect(strokesHitBySegment(st.strokes.values(), { x: 50, y: 0 }, { x: 50, y: 60 }, 4)).toEqual([
      S1,
    ]);
    expect(
      strokesHitBySegment(st.strokes.values(), { x: 50, y: 100 }, { x: 60, y: 120 }, 4),
    ).toEqual([]);
  });
});
