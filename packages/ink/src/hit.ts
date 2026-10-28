import type { InkPoint } from '@chakchak/contracts';
import type { Stroke } from './strokes.js';

/** 점과 선분의 최단 거리 */
export function distanceToSegment(p: InkPoint, a: InkPoint, b: InkPoint): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  let t = 0;
  if (len2 > 0) t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
  const cx = a.x + t * dx;
  const cy = a.y + t * dy;
  return Math.hypot(p.x - cx, p.y - cy);
}

/** 획이 점 p에서 radius 안에 있는지 (획 두께 절반을 더한다) */
export function strokeHitsPoint(stroke: Stroke, p: InkPoint, radius: number): boolean {
  const r = radius + stroke.style.width / 2;
  const pts = stroke.points;
  if (pts.length === 0) return false;
  if (pts.length === 1) return Math.hypot(p.x - pts[0]!.x, p.y - pts[0]!.y) <= r;
  for (let i = 1; i < pts.length; i++) {
    if (distanceToSegment(p, pts[i - 1]!, pts[i]!) <= r) return true;
  }
  return false;
}

/**
 * 지우개 경로(a→b)에 닿는 획 ID. 획 단위 지우개(03 UX: 획 전체 삭제). 경로를 보간해 빠른 움직임에도 빠지지 않게 한다.
 */
export function strokesHitBySegment(
  strokes: Iterable<Stroke>,
  a: InkPoint,
  b: InkPoint,
  radius: number,
): string[] {
  const hit: string[] = [];
  const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / Math.max(1, radius)));
  for (const s of strokes) {
    if (s.deleted) continue;
    let found = false;
    for (let i = 0; i <= steps && !found; i++) {
      const t = i / steps;
      found = strokeHitsPoint(s, { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }, radius);
    }
    if (found) hit.push(s.id);
  }
  return hit;
}
