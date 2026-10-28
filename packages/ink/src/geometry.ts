import type { NormalizedRect, Rotation } from '@chakchak/contracts';

export interface Point2 {
  x: number;
  y: number;
}
export interface Size {
  width: number;
  height: number;
}
export interface PixelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

/**
 * 두 드래그 점(정규화 좌표, 어느 방향이든)으로 경계 안의 정규화 사각형을 만든다.
 * 반대 방향 드래그(PDF-02)와 페이지 밖 드래그를 모두 처리한다. 너비·높이가 0이면 null.
 */
export function rectFromDrag(a: Point2, b: Point2, minSize = 0): NormalizedRect | null {
  const x1 = clamp01(Math.min(a.x, b.x));
  const x2 = clamp01(Math.max(a.x, b.x));
  const y1 = clamp01(Math.min(a.y, b.y));
  const y2 = clamp01(Math.max(a.y, b.y));
  const width = x2 - x1;
  const height = y2 - y1;
  if (width <= minSize || height <= minSize) return null;
  return { x: x1, y: y1, width, height };
}

/** 사각형을 [0,1] 경계 안으로 이동/축소한다. 크기를 우선 보존하고 들어가지 않으면 잘라낸다. */
export function clampRect(r: NormalizedRect): NormalizedRect {
  const width = Math.min(1, Math.max(0, r.width));
  const height = Math.min(1, Math.max(0, r.height));
  const x = Math.min(1 - width, Math.max(0, r.x));
  const y = Math.min(1 - height, Math.max(0, r.y));
  return { x, y, width, height };
}

/** 사각형 이동 후 클램프 (크기 보존) */
export function moveRect(r: NormalizedRect, dx: number, dy: number): NormalizedRect {
  return clampRect({ ...r, x: r.x + dx, y: r.y + dy });
}

export type Corner = 'nw' | 'ne' | 'sw' | 'se';

/** 모서리를 잡고 끌 때. 반대 모서리는 고정하며, 지나쳐 끌면 뒤집힌 사각형을 정규화한다. */
export function resizeRect(
  r: NormalizedRect,
  corner: Corner,
  to: Point2,
  minSize = 0.005,
): NormalizedRect {
  const fixed: Point2 = {
    x: corner === 'nw' || corner === 'sw' ? r.x + r.width : r.x,
    y: corner === 'nw' || corner === 'ne' ? r.y + r.height : r.y,
  };
  const next = rectFromDrag(fixed, { x: clamp01(to.x), y: clamp01(to.y) });
  if (!next || next.width < minSize || next.height < minSize) return r;
  return next;
}

/** 회전 후 페이지 크기 (90/270이면 폭·높이 교환) */
export function rotatedSize(size: Size, rotation: Rotation): Size {
  return rotation === 90 || rotation === 270
    ? { width: size.height, height: size.width }
    : { width: size.width, height: size.height };
}

/**
 * 회전된 페이지(좌상단 원점) 기준 정규화 rect → 회전 없는 원본 페이지 좌표(PDF point, 좌상단 원점).
 * 미리보기 캔버스 크기와 무관하게 같은 결과가 나온다(PDF-03). pageWidthPt/pageHeightPt는 회전 전 크기.
 */
export function rotatedRectToPdfPoints(
  rect: NormalizedRect,
  rotation: Rotation,
  pageWidthPt: number,
  pageHeightPt: number,
): PixelRect {
  const W = pageWidthPt;
  const H = pageHeightPt;
  const rs = rotatedSize({ width: W, height: H }, rotation);
  // 회전된 페이지 픽셀(pt) 사각형
  const rx = rect.x * rs.width;
  const ry = rect.y * rs.height;
  const rw = rect.width * rs.width;
  const rh = rect.height * rs.height;
  // 회전된 좌표계의 네 꼭짓점을 원본 좌표계로 되돌린다. (시계방향 rotation)
  // rotation 90: 원본 (x,y) → 회전 (W' - y..., ) 를 역으로 적용.
  const inv = (p: Point2): Point2 => {
    switch (rotation) {
      case 0:
        return p;
      case 90:
        return { x: p.y, y: H - p.x };
      case 180:
        return { x: W - p.x, y: H - p.y };
      case 270:
        return { x: W - p.y, y: p.x };
    }
  };
  const corners = [
    inv({ x: rx, y: ry }),
    inv({ x: rx + rw, y: ry }),
    inv({ x: rx, y: ry + rh }),
    inv({ x: rx + rw, y: ry + rh }),
  ];
  const xs = corners.map((c) => c.x);
  const ys = corners.map((c) => c.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

/** 역변환: 원본 페이지 pt 사각형 → 회전된 페이지 기준 정규화 rect. 왕복 테스트용·크롭 복원용. */
export function pdfPointsToRotatedRect(
  r: PixelRect,
  rotation: Rotation,
  pageWidthPt: number,
  pageHeightPt: number,
): NormalizedRect {
  const W = pageWidthPt;
  const H = pageHeightPt;
  const fwd = (p: Point2): Point2 => {
    switch (rotation) {
      case 0:
        return p;
      case 90:
        return { x: H - p.y, y: p.x };
      case 180:
        return { x: W - p.x, y: H - p.y };
      case 270:
        return { x: p.y, y: W - p.x };
    }
  };
  const rs = rotatedSize({ width: W, height: H }, rotation);
  const corners = [
    fwd({ x: r.x, y: r.y }),
    fwd({ x: r.x + r.width, y: r.y }),
    fwd({ x: r.x, y: r.y + r.height }),
    fwd({ x: r.x + r.width, y: r.y + r.height }),
  ];
  const xs = corners.map((c) => c.x);
  const ys = corners.map((c) => c.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return clampRect({
    x: x / rs.width,
    y: y / rs.height,
    width: (Math.max(...xs) - x) / rs.width,
    height: (Math.max(...ys) - y) / rs.height,
  });
}

/** 정규화 rect → 주어진 캔버스 픽셀 사각형 (정수 반올림, 최소 1px) */
export function rectToPixels(rect: NormalizedRect, canvas: Size): PixelRect {
  const x = Math.round(rect.x * canvas.width);
  const y = Math.round(rect.y * canvas.height);
  const x2 = Math.round((rect.x + rect.width) * canvas.width);
  const y2 = Math.round((rect.y + rect.height) * canvas.height);
  return { x, y, width: Math.max(1, x2 - x), height: Math.max(1, y2 - y) };
}
