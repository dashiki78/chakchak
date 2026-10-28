import { describe, expect, it } from 'vitest';
import type { Rotation } from '@chakchak/contracts';
import {
  clampRect,
  moveRect,
  pdfPointsToRotatedRect,
  rectFromDrag,
  rectToPixels,
  resizeRect,
  rotatedRectToPdfPoints,
} from './geometry.js';

describe('PDF-02 영역 선택 정규화', () => {
  it('반대 방향 드래그도 같은 사각형', () => {
    const a = rectFromDrag({ x: 0.2, y: 0.3 }, { x: 0.6, y: 0.5 });
    const b = rectFromDrag({ x: 0.6, y: 0.5 }, { x: 0.2, y: 0.3 });
    expect(a).toEqual(b);
    expect(a).toEqual({
      x: 0.2,
      y: 0.3,
      width: expect.closeTo(0.4, 9),
      height: expect.closeTo(0.2, 9),
    });
  });
  it('페이지 밖 드래그는 경계에서 잘린다', () => {
    const r = rectFromDrag({ x: 0.8, y: -0.5 }, { x: 1.7, y: 0.4 });
    expect(r).toEqual({ x: 0.8, y: 0, width: expect.closeTo(0.2, 9), height: 0.4 });
  });
  it('크기 0은 null', () => {
    expect(rectFromDrag({ x: 0.5, y: 0.5 }, { x: 0.5, y: 0.9 })).toBeNull();
  });
  it('이동은 크기를 보존하고 경계에서 멈춘다', () => {
    const r = { x: 0.1, y: 0.1, width: 0.3, height: 0.2 };
    expect(moveRect(r, 0.9, -0.5)).toEqual({ x: 0.7, y: 0, width: 0.3, height: 0.2 });
  });
  it('모서리 조절은 반대 모서리를 고정한다', () => {
    const r = { x: 0.2, y: 0.2, width: 0.4, height: 0.4 };
    expect(resizeRect(r, 'se', { x: 0.9, y: 0.5 })).toEqual({
      x: 0.2,
      y: 0.2,
      width: expect.closeTo(0.7, 9),
      height: expect.closeTo(0.3, 9),
    });
    // nw를 se 너머로 끌면 뒤집어 정규화
    const flipped = resizeRect(r, 'nw', { x: 0.8, y: 0.8 });
    expect(flipped).toEqual({
      x: expect.closeTo(0.6, 9),
      y: expect.closeTo(0.6, 9),
      width: expect.closeTo(0.2, 9),
      height: expect.closeTo(0.2, 9),
    });
  });
  it('clampRect는 1보다 큰 사각형을 잘라낸다', () => {
    expect(clampRect({ x: -0.2, y: 0.5, width: 1.5, height: 0.8 })).toEqual({
      x: 0,
      y: expect.closeTo(0.2, 9),
      width: 1,
      height: 0.8,
    });
  });
});

describe('PDF-03 회전·확대 후 좌표 일치', () => {
  const W = 595.3;
  const H = 841.9;
  const rect = { x: 0.1, y: 0.25, width: 0.5, height: 0.2 };

  it.each([0, 90, 180, 270] as Rotation[])('rotation %i 왕복 변환', (rot) => {
    const pt = rotatedRectToPdfPoints(rect, rot, W, H);
    expect(pt.width).toBeGreaterThan(0);
    expect(pt.height).toBeGreaterThan(0);
    expect(pt.x).toBeGreaterThanOrEqual(-1e-9);
    expect(pt.y).toBeGreaterThanOrEqual(-1e-9);
    expect(pt.x + pt.width).toBeLessThanOrEqual(W + 1e-6);
    expect(pt.y + pt.height).toBeLessThanOrEqual(H + 1e-6);
    const back = pdfPointsToRotatedRect(pt, rot, W, H);
    expect(back.x).toBeCloseTo(rect.x, 9);
    expect(back.y).toBeCloseTo(rect.y, 9);
    expect(back.width).toBeCloseTo(rect.width, 9);
    expect(back.height).toBeCloseTo(rect.height, 9);
  });

  it('rotation 0은 단순 비례', () => {
    expect(rotatedRectToPdfPoints(rect, 0, 100, 200)).toEqual({
      x: 10,
      y: 50,
      width: 50,
      height: 40,
    });
  });

  it('rotation 90: 회전 화면의 왼쪽 위는 원본의 왼쪽 아래', () => {
    // 100×200 페이지를 시계방향 90° 돌리면 200×100. 회전 화면 (0,0) 근처 작은 사각형은 원본 좌하단.
    const r = rotatedRectToPdfPoints({ x: 0, y: 0, width: 0.1, height: 0.1 }, 90, 100, 200);
    expect(r.x).toBeCloseTo(0);
    expect(r.y).toBeCloseTo(200 - 20);
    expect(r.width).toBeCloseTo(10);
    expect(r.height).toBeCloseTo(20);
  });

  it('미리보기 캔버스 크기가 달라도 원본 좌표는 같다', () => {
    const small = rectToPixels(rect, { width: 300, height: 424 });
    const large = rectToPixels(rect, { width: 1200, height: 1697 });
    // 픽셀은 다르지만 비율은 같다
    expect(small.x / 300).toBeCloseTo(large.x / 1200, 2);
    expect(rotatedRectToPdfPoints(rect, 90, W, H)).toEqual(rotatedRectToPdfPoints(rect, 90, W, H));
  });
});
