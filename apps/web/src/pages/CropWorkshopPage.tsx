import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router';
import type {
  BlockListItemDto,
  BlockVersionDto,
  NormalizedRect,
  Rotation,
  TextbookDto,
} from '@chakchak/contracts';
import { moveRect, rectFromDrag, resizeRect, type Corner } from '@chakchak/ink';
import { api, ApiError } from '../api/client';
import { assetUrl, uploadAsset } from '../api/assets';
import {
  closePdf,
  openPdfFromUrl,
  PageCache,
  PdfOpenError,
  renderCrop,
  renderPage,
  type PDFDocumentProxy,
  type RenderedPage,
} from '../pdf/engine';

const ZOOMS = [0.6, 0.8, 1, 1.25, 1.5, 2, 2.5];

type Drag =
  | { mode: 'create'; start: { x: number; y: number } }
  | { mode: 'move'; start: { x: number; y: number }; orig: NormalizedRect }
  | { mode: 'resize'; corner: Corner };

interface SavedCrop {
  versionId: string;
  title: string;
  pageIndex: number;
  previewUrl: string;
}

export function CropWorkshopPage() {
  const { textbookId = '' } = useParams();
  const [book, setBook] = useState<TextbookDto | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [pageIndex, setPageIndex] = useState(0);
  const [pageInput, setPageInput] = useState('1');
  const [zoom, setZoom] = useState(1);
  const [rotation, setRotation] = useState<Rotation>(0);
  const [rendered, setRendered] = useState<RenderedPage | null>(null);
  const [rendering, setRendering] = useState(false);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [sel, setSel] = useState<NormalizedRect | null>(null);
  const [title, setTitle] = useState('');
  const [titleTouched, setTitleTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState<SavedCrop[]>([]);
  const [pageCounts, setPageCounts] = useState<Record<number, number>>({});

  const cache = useMemo(() => new PageCache(6), []);
  const renderToken = useRef(0);
  const dragRef = useRef<Drag | null>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLInputElement>(null);

  const version = book?.versions[0] ?? null;
  const pageCount = doc?.numPages ?? version?.pageCount ?? 0;

  // 교재·PDF 로드
  useEffect(() => {
    let alive = true;
    let opened: PDFDocumentProxy | null = null;
    (async () => {
      try {
        const b = await api<TextbookDto>('GET', `/textbooks/${textbookId}`);
        if (!alive) return;
        setBook(b);
        const v = b.versions[0];
        if (!v) throw new Error('교재 버전이 없습니다.');
        const url = await assetUrl(v.pdfAssetId);
        opened = await openPdfFromUrl(url);
        if (!alive) return;
        setDoc(opened);
        const list = await api<{ blocks: BlockListItemDto[] }>('GET', `/blocks?textbookId=${b.id}`);
        if (!alive) return;
        const counts: Record<number, number> = {};
        for (const it of list.blocks)
          if (it.source) counts[it.source.pageIndex] = (counts[it.source.pageIndex] ?? 0) + 1;
        setPageCounts(counts);
      } catch (e) {
        if (!alive) return;
        setFatal(
          e instanceof PdfOpenError || e instanceof Error ? e.message : '교재를 열지 못했습니다.',
        );
      }
    })();
    return () => {
      alive = false;
      cache.clear();
      void closePdf(opened);
    };
  }, [textbookId, cache]);

  // 페이지 렌더 (렌더 토큰으로 오래된 결과 폐기, PDF-04)
  useEffect(() => {
    if (!doc) return;
    const token = ++renderToken.current;
    const key = cache.key(pageIndex, zoom, rotation);
    const hit = cache.get(key);
    setSel(null);
    if (hit) {
      setRendered(hit);
      setRendering(false);
      return;
    }
    setRendering(true);
    setRenderError(null);
    const signal = { cancelled: false };
    const scale = zoom * 1.5; // 미리보기 기본 배율(화면 CSS 폭과 별개)
    renderPage(doc, pageIndex, scale, rotation, signal)
      .then((rp) => {
        if (token !== renderToken.current) return; // 그 사이 다른 페이지로 이동
        cache.set(key, rp);
        setRendered(rp);
        setRendering(false);
      })
      .catch((e) => {
        if (token !== renderToken.current) return;
        setRendering(false);
        if ((e as { name?: string }).name === 'RenderingCancelledException') return;
        setRenderError(
          '페이지를 표시하지 못했습니다. 다른 페이지를 선택하거나 PDF를 다시 등록해 주세요.',
        );
      });
    return () => {
      signal.cancelled = true;
    };
  }, [doc, pageIndex, zoom, rotation, cache]);

  useEffect(() => setPageInput(String(pageIndex + 1)), [pageIndex]);

  const autoTitle = useCallback(
    (pi: number) => {
      const n = (pageCounts[pi] ?? 0) + 1;
      return `${book?.title ?? '교재'} p.${pi + 1} 문제 ${n}`;
    },
    [book, pageCounts],
  );
  useEffect(() => {
    if (!titleTouched) setTitle(autoTitle(pageIndex));
  }, [pageIndex, pageCounts, titleTouched, autoTitle]);

  const goPage = (pi: number) => {
    if (!doc) return;
    const clamped = Math.max(0, Math.min(doc.numPages - 1, pi));
    setPageIndex(clamped);
  };

  // --- 선택 영역 상호작용 (PDF-02) ---
  const toNorm = (ev: React.PointerEvent) => {
    const r = overlayRef.current!.getBoundingClientRect();
    return { x: (ev.clientX - r.left) / r.width, y: (ev.clientY - r.top) / r.height };
  };
  const onDown = (ev: React.PointerEvent) => {
    if (!rendered || saving) return;
    const target = ev.target as HTMLElement;
    ev.currentTarget.setPointerCapture(ev.pointerId);
    const p = toNorm(ev);
    const corner = target.dataset.corner as Corner | undefined;
    if (corner && sel) dragRef.current = { mode: 'resize', corner };
    else if (target.dataset.role === 'sel' && sel)
      dragRef.current = { mode: 'move', start: p, orig: sel };
    else {
      dragRef.current = { mode: 'create', start: p };
      setSel(null);
    }
  };
  const onMove = (ev: React.PointerEvent) => {
    const d = dragRef.current;
    if (!d) return;
    const p = toNorm(ev);
    if (d.mode === 'create') setSel(rectFromDrag(d.start, p, 0.004));
    else if (d.mode === 'move') setSel(moveRect(d.orig, p.x - d.start.x, p.y - d.start.y));
    else setSel((s) => (s ? resizeRect(s, d.corner, p) : s));
  };
  const onUp = () => {
    dragRef.current = null;
  };

  // --- 저장 (Enter 또는 버튼, 입력창 Enter 제외) ---
  const save = useCallback(async () => {
    if (!doc || !rendered || !sel || !version || saving) return;
    // 저장 요청은 선택이 만들어진 페이지·회전으로 고정한다(렌더 중 페이지 전환 방지, PDF-04)
    const pi = rendered.pageIndex;
    const rot = rendered.rotation;
    const rect = sel;
    const t = (title.trim() || autoTitle(pi)).slice(0, 120);
    setSaving(true);
    setSaveError(null);
    try {
      const crop = await renderCrop(doc, pi, rot, rect);
      const asset = await uploadAsset('PROBLEM_CROP', crop.blob, { filename: `${t}.png` });
      const dto = await api<BlockVersionDto>(
        'POST',
        '/blocks/crops',
        {
          textbookVersionId: version.id,
          pageIndex: pi,
          rotation: rot,
          rect,
          viewportConvention: 'rotated-page-top-left',
          cropAssetId: asset.id,
          imageWidth: crop.width,
          imageHeight: crop.height,
          title: t,
        },
        { idempotencyKey: crypto.randomUUID() },
      );
      const previewUrl = URL.createObjectURL(crop.blob);
      setSaved((s) => [{ versionId: dto.id, title: dto.title, pageIndex: pi, previewUrl }, ...s]);
      setPageCounts((c) => ({ ...c, [pi]: (c[pi] ?? 0) + 1 }));
      setTitleTouched(false);
      setSel(null); // 같은 페이지에 머물며 다음 크롭 준비 (PDF-05)
    } catch (e) {
      setSaveError(
        e instanceof ApiError || e instanceof Error ? e.message : '저장에 실패했습니다.',
      );
    } finally {
      setSaving(false);
    }
  }, [doc, rendered, sel, version, saving, title, autoTitle]);

  useEffect(() => {
    const h = (ev: KeyboardEvent) => {
      const tag = (ev.target as HTMLElement | null)?.tagName;
      const inInput = tag === 'INPUT' || tag === 'TEXTAREA';
      if (ev.key === 'Enter' && !inInput && sel) {
        ev.preventDefault();
        void save();
      } else if (ev.key === 'Escape') setSel(null);
      else if (!inInput && ev.key === 'ArrowRight') goPage(pageIndex + 1);
      else if (!inInput && ev.key === 'ArrowLeft') goPage(pageIndex - 1);
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [save, sel, pageIndex, doc]);

  if (fatal)
    return (
      <>
        <div className="topbar">
          <h1>크롭 작업실</h1>
          <Link className="btn" to="/teacher/materials">
            교재함으로
          </Link>
        </div>
        <section className="panel">
          <p className="error">{fatal}</p>
        </section>
      </>
    );

  const cssWidth = rendered ? rendered.canvas.width / 1.5 : 0; // 렌더 배율 1.5×zoom → 표시 폭은 zoom에 비례
  const selStyle = sel
    ? {
        left: `${sel.x * 100}%`,
        top: `${sel.y * 100}%`,
        width: `${sel.width * 100}%`,
        height: `${sel.height * 100}%`,
      }
    : undefined;

  return (
    <div className="workshop">
      <div className="topbar">
        <div>
          <h1>{book?.title ?? '…'}</h1>
          <span className="muted">
            v{version?.version} · {pageCount}페이지
          </span>
        </div>
        <Link className="btn" to="/teacher/materials">
          교재함으로
        </Link>
      </div>

      <div className="workshop-grid">
        <div className="workshop-main">
          <div className="toolbar">
            <button onClick={() => goPage(pageIndex - 1)} disabled={!doc || pageIndex === 0}>
              ◀ 이전
            </button>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                goPage(Number(pageInput) - 1);
              }}
            >
              <input
                className="page-input"
                value={pageInput}
                onChange={(e) => setPageInput(e.target.value.replace(/\D/g, ''))}
                aria-label="페이지"
              />
              <span className="muted"> / {pageCount}</span>
            </form>
            <button
              onClick={() => goPage(pageIndex + 1)}
              disabled={!doc || pageIndex >= pageCount - 1}
            >
              다음 ▶
            </button>
            <span className="sep" />
            <button
              onClick={() => setZoom((z) => ZOOMS[Math.max(0, ZOOMS.indexOf(z) - 1)] ?? z)}
              disabled={zoom === ZOOMS[0]}
            >
              −
            </button>
            <span className="zoom">{Math.round(zoom * 100)}%</span>
            <button
              onClick={() =>
                setZoom((z) => ZOOMS[Math.min(ZOOMS.length - 1, ZOOMS.indexOf(z) + 1)] ?? z)
              }
              disabled={zoom === ZOOMS[ZOOMS.length - 1]}
            >
              +
            </button>
            <button onClick={() => setRotation((r) => ((r + 90) % 360) as Rotation)}>
              ↻ 회전 {rotation}°
            </button>
            <span className="sep" />
            <span className="muted hint">
              드래그로 문제 영역 선택 → Enter 또는 저장. ← → 페이지 이동
            </span>
          </div>

          <div className="page-area">
            {renderError && <p className="error">{renderError}</p>}
            {!rendered && !renderError && <p className="muted">페이지 렌더 중…</p>}
            {rendered && (
              <div
                className="page-stage"
                style={{
                  width: cssWidth,
                  aspectRatio: `${rendered.canvas.width} / ${rendered.canvas.height}`,
                }}
              >
                <CanvasView canvas={rendered.canvas} />
                <div
                  ref={overlayRef}
                  className={`sel-overlay ${rendering ? 'busy' : ''}`}
                  onPointerDown={onDown}
                  onPointerMove={onMove}
                  onPointerUp={onUp}
                  onPointerCancel={onUp}
                >
                  {sel && (
                    <div className="sel" data-role="sel" style={selStyle}>
                      {(['nw', 'ne', 'sw', 'se'] as Corner[]).map((c) => (
                        <span key={c} className={`handle ${c}`} data-corner={c} />
                      ))}
                    </div>
                  )}
                </div>
                {rendering && <div className="page-busy">렌더 중…</div>}
              </div>
            )}
          </div>
        </div>

        <aside className="workshop-side">
          <section className="panel">
            <h2>한 문제 블록 만들기</h2>
            <label className="field">
              <span>블록 이름</span>
              <input
                ref={titleRef}
                value={title}
                onChange={(e) => {
                  setTitle(e.target.value);
                  setTitleTouched(true);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    titleRef.current?.blur();
                  }
                }}
              />
            </label>
            <p className="muted small">
              {sel
                ? `선택 영역: ${Math.round(sel.width * 100)}% × ${Math.round(sel.height * 100)}% (p.${pageIndex + 1}, ${rotation}°)`
                : '페이지에서 영역을 드래그하세요.'}
            </p>
            <button className="primary wide" disabled={!sel || saving} onClick={() => void save()}>
              {saving ? '저장 중…' : '크롭 저장 (Enter)'}
            </button>
            {saveError && (
              <p className="error" role="alert">
                {saveError}
              </p>
            )}
            <p className="muted small">
              저장하면 원본 교재·페이지·좌표·회전이 함께 기록되고 정답을 쓸 수 있는 초안이
              만들어집니다. 정답은 <Link to="/teacher/blocks">블록 보관함</Link>에서 작성합니다.
            </p>
          </section>

          <section className="panel">
            <h2>이번에 만든 블록 ({saved.length})</h2>
            {saved.length === 0 && <p className="muted small">아직 없음</p>}
            <ul className="crop-list">
              {saved.map((s) => (
                <li key={s.versionId}>
                  <img src={s.previewUrl} alt="" />
                  <div>
                    <Link to={`/teacher/blocks/${s.versionId}`}>{s.title}</Link>
                    <div className="muted small">p.{s.pageIndex + 1} · 서버 저장됨</div>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        </aside>
      </div>
    </div>
  );
}

/** 렌더된 캔버스를 DOM에 붙인다 (복사 없이 그대로 표시) */
function CanvasView({ canvas }: { canvas: HTMLCanvasElement }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.replaceChildren(canvas);
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.style.display = 'block';
  }, [canvas]);
  return <div ref={ref} className="canvas-host" />;
}
