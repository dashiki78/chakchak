import { useEffect, useMemo, useRef, useState } from 'react';
import type { InkLayerDto, StrokeStyle } from '@chakchak/contracts';
import { api } from '../api/client';
import { assetUrl } from '../api/assets';
import { SaveStatus } from '../components/SaveStatus';
import { InkCanvas, type InkTool } from './InkCanvas';
import { LeaseBanner } from './LeaseBanner';
import { useInkDocument } from './useInkDocument';

/** 교사 첨삭 기본색. 학생 기본색(진회색·파랑)·정답 겹침(빨강)과 구분되는 주황 계열 */
export const TEACHER_COLORS = ['#e8590c', '#b3261e', '#1d4ed8', '#087f75'];
const ZOOMS = [0.75, 1, 1.25, 1.5, 2, 3];

/**
 * 교사 첨삭 (M4-3, 03 §8 확대 화면). 학생 풀이 문서 위에 교사 전용 TEACHER 레이어로 쓴다.
 * 학생 획은 겹쳐 보이기만 하고 지우개가 닿지 않는다. 획은 ink 채널로 학생 태블릿에 즉시 보인다.
 * 레이어는 처음 열 때 서버에 만들고(교사 1명당 하나) 그 뒤에는 그대로 쓴다.
 */
export function TeacherInk({
  documentId,
  backgroundAssetId,
  logicalWidth,
  logicalHeight,
  maxWidth,
  maxHeight = 'calc(100vh - 320px)',
  touchDraw = false,
  onReady,
}: {
  documentId: string;
  backgroundAssetId: string | null;
  logicalWidth: number;
  logicalHeight: number;
  maxWidth?: number;
  maxHeight?: string;
  /** 태블릿에서 손가락으로도 그릴지 (기본: 펜·마우스만) */
  touchDraw?: boolean;
  onReady?: (layerId: string) => void;
}) {
  const [layerId, setLayerId] = useState<string | null>(null);
  const [layerError, setLayerError] = useState<string | null>(null);
  const [bg, setBg] = useState<string | null>(null);
  const [tool, setTool] = useState<InkTool>('PEN');
  const [color, setColor] = useState(TEACHER_COLORS[0]!);
  const [width, setWidth] = useState(3);
  const [zoom, setZoom] = useState(1);
  const [busy, setBusy] = useState(false);
  const ink = useInkDocument(documentId, layerId);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;

  useEffect(() => {
    let alive = true;
    setLayerId(null);
    setLayerError(null);
    api<{ layer: InkLayerDto; created: boolean }>('POST', `/ink/${documentId}/layers`, {
      kind: 'TEACHER',
    })
      .then((r) => {
        if (!alive) return;
        setLayerId(r.layer.id);
        onReadyRef.current?.(r.layer.id);
      })
      .catch(
        (e) =>
          alive && setLayerError(e instanceof Error ? e.message : '첨삭 레이어를 열지 못했습니다.'),
      );
    return () => {
      alive = false;
    };
  }, [documentId]);

  useEffect(() => {
    let alive = true;
    setBg(null);
    if (backgroundAssetId)
      assetUrl(backgroundAssetId)
        .then((u) => alive && setBg(u))
        .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [backgroundAssetId]);

  const style: StrokeStyle = useMemo(() => ({ tool: 'PEN', color, width }), [color, width]);
  const writable = !!layerId && ink.ready && !ink.leaseBlock;
  const studentStrokes = ink.otherStrokes.length;

  return (
    <div
      className="teacher-ink"
      data-teacher-strokes={ink.strokes.length}
      data-layer={layerId ?? ''}
    >
      <div className="toolbar learn-tools teacher-tools">
        <button
          className={tool === 'PEN' ? 'active' : ''}
          onClick={() => setTool('PEN')}
          disabled={!writable}
        >
          첨삭 펜
        </button>
        <button
          className={tool === 'ERASER' ? 'active' : ''}
          onClick={() => setTool('ERASER')}
          disabled={!writable}
          title="내 첨삭만 지워집니다"
        >
          지우개
        </button>
        <button className={tool === 'PAN' ? 'active' : ''} onClick={() => setTool('PAN')}>
          이동
        </button>
        <span className="sep" />
        {TEACHER_COLORS.map((c) => (
          <button
            key={c}
            className={`swatch ${color === c ? 'active' : ''}`}
            style={{ background: c }}
            onClick={() => {
              setColor(c);
              setTool('PEN');
            }}
            aria-label={`첨삭 색 ${c}`}
          />
        ))}
        <input
          type="range"
          min={2}
          max={10}
          value={width}
          onChange={(e) => setWidth(Number(e.target.value))}
          aria-label="첨삭 굵기"
        />
        <span className="sep" />
        <button onClick={ink.undo} disabled={!ink.canUndo || !writable}>
          ↶
        </button>
        <button onClick={ink.redo} disabled={!ink.canRedo || !writable}>
          ↷
        </button>
        <span className="sep" />
        <button onClick={() => setZoom((z) => stepZoom(z, -1))} disabled={zoom <= ZOOMS[0]!}>
          −
        </button>
        <span className="zoom">{Math.round(zoom * 100)}%</span>
        <button
          onClick={() => setZoom((z) => stepZoom(z, 1))}
          disabled={zoom >= ZOOMS[ZOOMS.length - 1]!}
        >
          +
        </button>
        <span className="sep" />
        <SaveStatus
          state={ink.saveState}
          detail={ink.pendingCount ? `미전송 ${ink.pendingCount}` : undefined}
        />
        <span className="muted small">
          첨삭 {ink.strokes.length}개 · 학생 획 {studentStrokes}개
        </span>
      </div>
      <LeaseBanner
        block={ink.leaseBlock}
        pendingCount={ink.pendingCount}
        busy={busy}
        onTakeover={() => {
          setBusy(true);
          void ink.takeover().finally(() => setBusy(false));
        }}
      />
      {layerError && <p className="error">{layerError}</p>}
      {ink.error && <p className="error">{ink.error}</p>}
      {!ink.ready || !layerId ? (
        <div className="asset-loading">불러오는 중…</div>
      ) : (
        <InkCanvas
          logicalWidth={logicalWidth}
          logicalHeight={logicalHeight}
          backgroundUrl={bg}
          strokes={ink.strokes}
          overlayStrokes={ink.otherStrokes}
          tool={tool}
          style={style}
          zoom={zoom}
          onZoomChange={setZoom}
          touchDraw={touchDraw}
          readOnly={!writable}
          onStroke={ink.addStroke}
          onErase={ink.eraseStrokes}
          {...(maxWidth !== undefined ? { maxWidth } : {})}
          maxHeight={maxHeight}
        />
      )}
    </div>
  );
}

function stepZoom(z: number, dir: 1 | -1): number {
  const near = ZOOMS.reduce((b, v) => (Math.abs(v - z) < Math.abs(b - z) ? v : b), ZOOMS[0]!);
  const i = Math.min(ZOOMS.length - 1, Math.max(0, ZOOMS.indexOf(near) + dir));
  return ZOOMS[i] ?? z;
}
