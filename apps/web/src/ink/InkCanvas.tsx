import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { InkPoint, StrokeStyle } from '@chakchak/contracts';
import { strokesHitBySegment, type Stroke } from '@chakchak/ink';

export type InkTool = 'PEN' | 'ERASER' | 'PAN';

interface Props {
  logicalWidth: number;
  logicalHeight: number;
  /** 문제 이미지 아래에 추가한 여백(논리 단위). 획 좌표는 그대로이고 그릴 수 있는 영역만 늘어난다 (INK-03). */
  extraHeight?: number;
  /** 배경(문제 이미지) URL. 별도 레이어로 그리며 절대 수정하지 않는다. */
  backgroundUrl?: string | null;
  strokes: Stroke[];
  /** 다른 작성자의 획(정답·교사 첨삭 등). 지우개 대상이 아니다. */
  overlayStrokes?: Stroke[];
  tool: InkTool;
  style: StrokeStyle;
  eraserRadius?: number;
  readOnly?: boolean;
  /** 확대 배율 (1 = 폭 맞춤). 손가락 두 개로도 바뀐다. */
  zoom?: number;
  onZoomChange?: (z: number) => void;
  /** 손가락 필기 허용 (기본 false: 손가락은 이동/확대, 03 §6) */
  touchDraw?: boolean;
  onStroke?: (style: StrokeStyle, points: InkPoint[]) => void;
  onErase?: (strokeIds: string[]) => void;
  /** 표시 최대 폭(px). 기본은 부모 폭 */
  maxWidth?: number;
  /** 스크롤 영역 최대 높이 CSS 값 */
  maxHeight?: string;
}

const MAX_CANVAS_PX = 4096;

/**
 * 논리 좌표계(logicalWidth × (logicalHeight+extraHeight)) 캔버스. 화면 크기·확대와 분리되어 있어 어디서든 같은 위치에 그려진다.
 * 레이어: 배경 이미지(img) → 다른 작성자 획 → 내 획(canvas) → 작성 중 획(canvas).
 * 펜·마우스는 그리기, 손가락은 이동(한 개)·확대(두 개). 펜이 닿아 있는 동안 손가락 입력은 무시한다(손바닥).
 * 실제 펜 기기 검증은 INK-04에서 기록한다.
 */
export function InkCanvas({
  logicalWidth,
  logicalHeight,
  extraHeight = 0,
  backgroundUrl,
  strokes,
  overlayStrokes = [],
  tool,
  style,
  eraserRadius = 12,
  readOnly = false,
  zoom = 1,
  onZoomChange,
  touchDraw = false,
  onStroke,
  onErase,
  maxWidth,
  maxHeight,
}: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const baseRef = useRef<HTMLCanvasElement>(null);
  const liveRef = useRef<HTMLCanvasElement>(null);
  const [fitWidth, setFitWidth] = useState(0);
  const drawing = useRef<{
    pointerId: number;
    pointerType: string;
    points: InkPoint[];
    last: InkPoint;
    t0: number;
  } | null>(null);
  const erased = useRef<Set<string>>(new Set());
  const pan = useRef<{ pointerId: number; x: number; y: number; sl: number; st: number } | null>(
    null,
  );
  const touches = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinch = useRef<{ dist: number; zoom: number } | null>(null);

  const totalHeight = logicalHeight + extraHeight;

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const w = Math.min(el.clientWidth, maxWidth ?? Infinity);
      setFitWidth(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [maxWidth]);

  const cssWidth = fitWidth * zoom;
  const cssHeight = cssWidth ? (cssWidth * totalHeight) / logicalWidth : 0;
  const rawDpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
  const dpr = Math.min(
    rawDpr,
    3,
    MAX_CANVAS_PX / Math.max(1, cssWidth),
    MAX_CANVAS_PX / Math.max(1, cssHeight),
  );

  const setupCanvas = useCallback(
    (c: HTMLCanvasElement | null) => {
      if (!c || !cssWidth) return null;
      const pw = Math.round(cssWidth * dpr);
      const ph = Math.round(cssHeight * dpr);
      if (c.width !== pw || c.height !== ph) {
        c.width = pw;
        c.height = ph;
      }
      const ctx = c.getContext('2d')!;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, c.width, c.height);
      const s = (cssWidth * dpr) / logicalWidth;
      ctx.scale(s, s);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      return ctx;
    },
    [cssWidth, cssHeight, dpr, logicalWidth],
  );

  const drawStroke = (ctx: CanvasRenderingContext2D, st: StrokeStyle, pts: InkPoint[]) => {
    if (!pts.length) return;
    ctx.strokeStyle = st.color;
    ctx.lineWidth = st.width;
    ctx.globalAlpha = st.tool === 'HIGHLIGHTER' ? 0.35 : 1;
    ctx.beginPath();
    if (pts.length === 1) {
      ctx.arc(pts[0]!.x, pts[0]!.y, st.width / 2, 0, Math.PI * 2);
      ctx.fillStyle = st.color;
      ctx.fill();
      ctx.globalAlpha = 1;
      return;
    }
    ctx.moveTo(pts[0]!.x, pts[0]!.y);
    for (let i = 1; i < pts.length - 1; i++) {
      const p = pts[i]!;
      const n = pts[i + 1]!;
      ctx.quadraticCurveTo(p.x, p.y, (p.x + n.x) / 2, (p.y + n.y) / 2);
    }
    const last = pts[pts.length - 1]!;
    ctx.lineTo(last.x, last.y);
    ctx.stroke();
    ctx.globalAlpha = 1;
  };

  const redrawBase = useCallback(() => {
    const ctx = setupCanvas(baseRef.current);
    if (!ctx) return;
    for (const s of overlayStrokes) drawStroke(ctx, s.style, s.points);
    for (const s of strokes) {
      if (erased.current.has(s.id)) continue;
      drawStroke(ctx, s.style, s.points);
    }
  }, [strokes, overlayStrokes, setupCanvas]);

  useEffect(() => {
    redrawBase();
  }, [redrawBase]);

  const toLogical = (
    clientX: number,
    clientY: number,
    pressure?: number,
    pointerType?: string,
  ): InkPoint => {
    const rect = liveRef.current!.getBoundingClientRect();
    const p: InkPoint = {
      x: Math.round(((clientX - rect.left) / rect.width) * logicalWidth * 100) / 100,
      y: Math.round(((clientY - rect.top) / rect.height) * totalHeight * 100) / 100,
    };
    if (pointerType === 'pen' && pressure !== undefined) p.p = Math.round(pressure * 100) / 100;
    return p;
  };

  const isDrawPointer = (ev: React.PointerEvent) =>
    ev.pointerType === 'pen' ||
    ev.pointerType === 'mouse' ||
    (ev.pointerType === 'touch' && touchDraw);

  const startPan = (ev: React.PointerEvent) => {
    const el = scrollRef.current!;
    pan.current = {
      pointerId: ev.pointerId,
      x: ev.clientX,
      y: ev.clientY,
      sl: el.scrollLeft,
      st: el.scrollTop,
    };
  };

  const onPointerDown = (ev: React.PointerEvent) => {
    const el = ev.currentTarget;
    if (ev.pointerType === 'touch') {
      touches.current.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      if (drawing.current && drawing.current.pointerType === 'pen') return; // 손바닥
      if (touches.current.size === 2 && onZoomChange) {
        const [a, b] = [...touches.current.values()];
        pinch.current = { dist: Math.hypot(a!.x - b!.x, a!.y - b!.y), zoom };
        pan.current = null;
        if (drawing.current && drawing.current.pointerType === 'touch') drawing.current = null;
        return;
      }
    }
    el.setPointerCapture(ev.pointerId);
    const wantsDraw = !readOnly && tool !== 'PAN' && isDrawPointer(ev);
    if (!wantsDraw) {
      if (ev.pointerType === 'mouse' && ev.button !== 0) return;
      startPan(ev);
      return;
    }
    if (drawing.current) return;
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;
    const p = toLogical(ev.clientX, ev.clientY, ev.pressure, ev.pointerType);
    drawing.current = {
      pointerId: ev.pointerId,
      pointerType: ev.pointerType,
      points: [{ ...p, t: 0 }],
      last: p,
      t0: performance.now(),
    };
    erased.current = new Set();
    if (tool === 'PEN') {
      const ctx = setupCanvas(liveRef.current);
      if (ctx) drawStroke(ctx, style, drawing.current.points);
    } else eraseAt(p, p);
  };

  const eraseAt = (a: InkPoint, b: InkPoint) => {
    const hits = strokesHitBySegment(strokes, a, b, eraserRadius).filter(
      (id) => !erased.current.has(id),
    );
    if (!hits.length) return;
    for (const id of hits) erased.current.add(id);
    redrawBase();
    onErase?.(hits);
  };

  const onPointerMove = (ev: React.PointerEvent) => {
    if (ev.pointerType === 'touch' && touches.current.has(ev.pointerId)) {
      touches.current.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      if (pinch.current && touches.current.size >= 2 && onZoomChange) {
        const [a, b] = [...touches.current.values()];
        const dist = Math.hypot(a!.x - b!.x, a!.y - b!.y);
        const z = Math.min(
          4,
          Math.max(0.5, (pinch.current.zoom * dist) / Math.max(1, pinch.current.dist)),
        );
        onZoomChange(Math.round(z * 100) / 100);
        return;
      }
    }
    if (pan.current && pan.current.pointerId === ev.pointerId) {
      const el = scrollRef.current!;
      el.scrollLeft = pan.current.sl - (ev.clientX - pan.current.x);
      el.scrollTop = pan.current.st - (ev.clientY - pan.current.y);
      return;
    }
    const d = drawing.current;
    if (!d || d.pointerId !== ev.pointerId) return;
    const native = ev.nativeEvent;
    const events =
      typeof native.getCoalescedEvents === 'function' ? native.getCoalescedEvents() : [native];
    for (const ne of events) {
      const p = toLogical(ne.clientX, ne.clientY, ne.pressure, ne.pointerType);
      if (Math.hypot(p.x - d.last.x, p.y - d.last.y) < 0.5) continue;
      if (tool === 'PEN') d.points.push({ ...p, t: Math.round(performance.now() - d.t0) });
      else eraseAt(d.last, p);
      d.last = p;
    }
    if (tool === 'PEN') {
      const ctx = setupCanvas(liveRef.current);
      if (ctx) drawStroke(ctx, style, d.points);
    }
  };

  const finish = (ev: React.PointerEvent) => {
    if (ev.pointerType === 'touch') {
      touches.current.delete(ev.pointerId);
      if (touches.current.size < 2) pinch.current = null;
    }
    if (pan.current && pan.current.pointerId === ev.pointerId) pan.current = null;
    const d = drawing.current;
    if (!d || d.pointerId !== ev.pointerId) return;
    drawing.current = null;
    if (tool === 'PEN') {
      setupCanvas(liveRef.current); // 작성 중 레이어 비우기
      if (d.points.length > 4000) d.points.length = 4000;
      onStroke?.(style, d.points);
    }
  };

  const bgHeightPct = (logicalHeight / totalHeight) * 100;
  // 폭을 재기 전(첫 프레임)에도 캔버스가 0×0이 되지 않도록 스테이지(100% × 비율)를 채운다.
  // 그래야 마운트 직후의 포인터 좌표도 올바른 논리 좌표로 바뀐다.
  const layerSize = cssWidth
    ? { width: cssWidth, height: cssHeight }
    : { width: '100%', height: '100%' };
  const cursor = readOnly
    ? 'default'
    : tool === 'PEN'
      ? 'crosshair'
      : tool === 'ERASER'
        ? 'cell'
        : 'grab';

  return (
    <div ref={scrollRef} className="ink-scroll" style={maxHeight ? { maxHeight } : undefined}>
      <div
        ref={stageRef}
        className="ink-stage"
        style={{
          width: cssWidth || '100%',
          height: cssHeight || undefined,
          aspectRatio: `${logicalWidth} / ${totalHeight}`,
        }}
      >
        {backgroundUrl && (
          <img
            className="ink-bg"
            src={backgroundUrl}
            alt=""
            draggable={false}
            style={{ height: `${bgHeightPct}%` }}
          />
        )}
        {extraHeight > 0 && (
          <div className="ink-margin" style={{ top: `${bgHeightPct}%` }} aria-hidden="true" />
        )}
        <canvas ref={baseRef} className="ink-layer" style={layerSize} />
        <canvas
          ref={liveRef}
          className="ink-layer ink-live"
          data-tool={readOnly ? 'none' : tool}
          style={{ ...layerSize, touchAction: 'none', cursor }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={finish}
          onPointerCancel={finish}
          onLostPointerCapture={finish}
        />
      </div>
    </div>
  );
}
