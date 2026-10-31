import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import type {
  BlockVersionDto,
  ProblemSourceListItemDto,
  StrokeStyle,
  TextbookDto,
  UnitDto,
} from '@chakchak/contracts';
import { api, ApiError } from '../api/client';
import { assetUrl, uploadAsset } from '../api/assets';
import { AssetImage } from '../components/AssetImage';
import { SaveStatus } from '../components/SaveStatus';
import { InkCanvas, type InkTool } from '../ink/InkCanvas';
import { useInkDocument } from '../ink/useInkDocument';
import { closePdf, openPdfFromUrl, renderPage, type PDFDocumentProxy } from '../pdf/engine';

const UNIT_KIND_LABEL: Record<string, string> = {
  PAGE: '페이지',
  PROBLEM: '한 문제',
  GROUP: '묶음',
};
const COLORS = ['#b3261e', '#172b35', '#087f75', '#1d4ed8'];
const PAGE_RENDER_WIDTH = 1400;
const GROUP_WIDTH = 1200;
const GROUP_GAP = 28;

/**
 * 독립 문제 세트 편집기 (03 §4): 교재 페이지 또는 크롭 문항을 순서대로 단위로 묶고, 단위마다 정답을 쓴다.
 * 페이지 이미지는 브라우저가 pdf.js로 렌더해 올리고, 묶음 이미지는 크롭 이미지를 세로로 이어 붙여 올린다.
 */
export function SetBlockEditor({
  dto,
  onChanged,
}: {
  dto: BlockVersionDto;
  onChanged: (d: BlockVersionDto) => void;
}) {
  const navigate = useNavigate();
  const [selectedUnitId, setSelectedUnitId] = useState<string | null>(dto.units[0]?.id ?? null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const editable = dto.status === 'DRAFT';
  const selected = dto.units.find((u) => u.id === selectedUnitId) ?? null;

  useEffect(() => {
    if (!selectedUnitId || !dto.units.some((u) => u.id === selectedUnitId))
      setSelectedUnitId(dto.units[0]?.id ?? null);
  }, [dto.units, selectedUnitId]);

  async function run(label: string, fn: () => Promise<void>) {
    setBusy(label);
    setError(null);
    setNotice(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof ApiError || e instanceof Error ? e.message : '실패했습니다.');
    } finally {
      setBusy(null);
    }
  }

  const reload = useCallback(async () => {
    const d = await api<BlockVersionDto>('GET', `/block-versions/${dto.id}`);
    onChanged(d);
    return d;
  }, [dto.id, onChanged]);

  const rename = (u: UnitDto, label: string) =>
    run(`rename:${u.id}`, async () => {
      if (label.trim() === u.label || !label.trim()) return;
      onChanged(
        await api<BlockVersionDto>('PATCH', `/block-versions/${dto.id}/units/${u.id}`, {
          label: label.trim(),
        }),
      );
    });
  const move = (i: number, dir: -1 | 1) =>
    run('order', async () => {
      const ids = dto.units.map((u) => u.id);
      const j = i + dir;
      if (j < 0 || j >= ids.length) return;
      [ids[i], ids[j]] = [ids[j]!, ids[i]!];
      onChanged(
        await api<BlockVersionDto>('PUT', `/block-versions/${dto.id}/units/order`, {
          unitIds: ids,
          expectedRevision: dto.revision,
        }),
      );
    });
  const remove = (u: UnitDto) =>
    run(`remove:${u.id}`, async () => {
      if (!window.confirm(`‘${u.label}’ 단위와 그 정답을 지울까요?`)) return;
      onChanged(await api<BlockVersionDto>('DELETE', `/block-versions/${dto.id}/units/${u.id}`));
    });
  const publish = () =>
    run('publish', async () => {
      const cur = await reload();
      const r = await api<BlockVersionDto>(
        'POST',
        `/block-versions/${dto.id}/publish`,
        { expectedRevision: cur.revision },
        { idempotencyKey: crypto.randomUUID() },
      );
      onChanged(r);
      setNotice(
        '게시했습니다. 이제 수업계획에 넣을 수 있습니다. 단위와 정답은 더 이상 바뀌지 않습니다.',
      );
    });
  const revise = () =>
    run('revise', async () => {
      const r = await api<BlockVersionDto>('POST', `/block-versions/${dto.id}/revise`, undefined, {
        idempotencyKey: crypto.randomUUID(),
      });
      navigate(`/teacher/blocks/${r.id}`);
    });
  const setMode = (u: UnitDto, mode: 'HANDWRITTEN' | 'TEACHER_DIRECT') =>
    run(`mode:${u.id}`, async () => {
      await api('PUT', `/block-versions/${dto.id}/units/${u.id}/answer`, { mode });
      await reload();
    });

  const missing = dto.units.filter((u) => u.answerMode === 'HANDWRITTEN' && !u.answer.hasStrokes);

  return (
    <div className="editor">
      <div className="topbar">
        <div>
          <h1>{dto.title}</h1>
          <div className="muted small">
            독립 문제 세트 ·{' '}
            {dto.status === 'PUBLISHED' ? `게시 v${dto.version}` : `초안 v${dto.version}`} · 단위{' '}
            {dto.units.length}개
            {dto.otherVersions.length > 0 && (
              <>
                {' · 다른 버전: '}
                {dto.otherVersions.map((v) => (
                  <Link key={v.id} to={`/teacher/blocks/${v.id}`} style={{ marginRight: 6 }}>
                    v{v.version}({v.status === 'PUBLISHED' ? '게시' : '초안'})
                  </Link>
                ))}
              </>
            )}
          </div>
        </div>
        <div className="row">
          {editable && (
            <button
              className="primary"
              disabled={busy !== null || dto.units.length === 0 || missing.length > 0}
              onClick={() => void publish()}
              title={
                missing.length
                  ? `정답이 없는 단위: ${missing.map((m) => m.label).join(', ')}`
                  : undefined
              }
            >
              {busy === 'publish' ? '게시 중…' : '세트 게시'}
            </button>
          )}
          {dto.status === 'PUBLISHED' && (
            <button disabled={busy !== null} onClick={() => void revise()}>
              수정용 새 버전 만들기
            </button>
          )}
          <Link className="btn" to="/teacher/blocks">
            보관함
          </Link>
        </div>
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {notice && <p className="status">{notice}</p>}
      {editable && missing.length > 0 && dto.units.length > 0 && (
        <p className="warn-box">
          정답이 없는 단위가 {missing.length}개 있습니다({missing.map((m) => m.label).join(', ')}).
          단위를 골라 정답을 쓰거나 ‘강사 직접 확인’으로 바꾸면 게시할 수 있습니다.
        </p>
      )}

      <div className="set-grid">
        <section className="panel set-units">
          <h2>단위 순서</h2>
          {dto.units.length === 0 && (
            <p className="muted small">
              오른쪽에서 교재 페이지나 크롭 문항 묶음을 추가하세요. 학생은 이 순서대로 한 단위씩
              풀고 채점합니다.
            </p>
          )}
          <ol className="unit-list">
            {dto.units.map((u, i) => (
              <li
                key={u.id}
                className={`unit-row ${u.id === selectedUnitId ? 'selected' : ''}`}
                onClick={() => setSelectedUnitId(u.id)}
              >
                <div className="order">
                  <span className="num">{i + 1}</span>
                  {editable && (
                    <>
                      <button
                        aria-label={`${u.label} 위로`}
                        disabled={busy !== null || i === 0}
                        onClick={(e) => {
                          e.stopPropagation();
                          void move(i, -1);
                        }}
                      >
                        ↑
                      </button>
                      <button
                        aria-label={`${u.label} 아래로`}
                        disabled={busy !== null || i === dto.units.length - 1}
                        onClick={(e) => {
                          e.stopPropagation();
                          void move(i, 1);
                        }}
                      >
                        ↓
                      </button>
                    </>
                  )}
                </div>
                <div className="thumb">
                  {u.backgroundAssetId && <AssetImage assetId={u.backgroundAssetId} />}
                </div>
                <div className="body">
                  {editable ? (
                    <input
                      className="unit-label"
                      defaultValue={u.label}
                      aria-label={`단위 ${i + 1} 라벨`}
                      onClick={(e) => e.stopPropagation()}
                      onBlur={(e) => void rename(u, e.target.value)}
                      onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
                    />
                  ) : (
                    <strong>{u.label}</strong>
                  )}
                  <div className="badges">
                    <span className="badge">{UNIT_KIND_LABEL[u.unitKind]}</span>
                    {u.problems.length > 0 && u.problems[0]!.textbookTitle && (
                      <span className="badge">
                        {u.problems[0]!.textbookTitle}
                        {u.unitKind === 'PAGE' &&
                          u.problems[0]!.pageIndex !== null &&
                          ` p.${u.problems[0]!.pageIndex + 1}`}
                        {u.unitKind !== 'PAGE' && ` · 문항 ${u.problems.length}개`}
                      </span>
                    )}
                    {u.answerMode === 'TEACHER_DIRECT' ? (
                      <span className="badge ok">강사 직접 확인</span>
                    ) : u.answer.hasStrokes ? (
                      <span className="badge ok">정답 있음</span>
                    ) : (
                      <span className="badge warn">정답 없음</span>
                    )}
                  </div>
                </div>
                {editable && (
                  <button
                    className="small-link"
                    disabled={busy !== null}
                    onClick={(e) => {
                      e.stopPropagation();
                      void remove(u);
                    }}
                  >
                    삭제
                  </button>
                )}
              </li>
            ))}
          </ol>
        </section>

        <section className="panel set-answer">
          {selected ? (
            <UnitAnswerEditor
              key={selected.id}
              versionId={dto.id}
              unit={selected}
              index={dto.units.findIndex((u) => u.id === selected.id)}
              editable={editable}
              busy={busy}
              onMode={(mode) => void setMode(selected, mode)}
              onStrokesChanged={() => void reload()}
            />
          ) : (
            <p className="muted">단위를 고르면 여기에서 정답을 씁니다.</p>
          )}
        </section>

        {editable && (
          <AddUnitPanel
            versionId={dto.id}
            busy={busy}
            setBusy={setBusy}
            setError={setError}
            onAdded={onChanged}
          />
        )}
      </div>
    </div>
  );
}

/** 단위 하나의 정답 손글씨 편집 (한 문제 블록 편집기와 같은 ink 문서 흐름). */
function UnitAnswerEditor({
  versionId,
  unit,
  index,
  editable,
  busy,
  onMode,
  onStrokesChanged,
}: {
  versionId: string;
  unit: UnitDto;
  index: number;
  editable: boolean;
  busy: string | null;
  onMode: (mode: 'HANDWRITTEN' | 'TEACHER_DIRECT') => void;
  onStrokesChanged: () => void;
}) {
  const ink = useInkDocument(unit.answer.inkDocumentId, unit.answer.layerId);
  const [bgUrl, setBgUrl] = useState<string | null>(null);
  const [tool, setTool] = useState<InkTool>('PEN');
  const [color, setColor] = useState(COLORS[0]!);
  const [width, setWidth] = useState(4);
  const canWrite =
    editable && (ink.snapshot?.writable ?? false) && unit.answerMode === 'HANDWRITTEN';
  const style: StrokeStyle = { tool: 'PEN', color, width };
  void versionId;

  useEffect(() => {
    let alive = true;
    if (unit.backgroundAssetId)
      assetUrl(unit.backgroundAssetId)
        .then((u) => alive && setBgUrl(u))
        .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [unit.backgroundAssetId]);

  // 획 유무가 바뀌면(첫 획·모두 지움) 목록 배지를 갱신
  const hasStrokes = ink.strokes.length > 0;
  useEffect(() => {
    if (ink.loading) return;
    if (hasStrokes !== unit.answer.hasStrokes && ink.saveState === 'SERVER_SAVED')
      onStrokesChanged();
  }, [hasStrokes, ink.loading, ink.saveState, unit.answer.hasStrokes, onStrokesChanged]);

  return (
    <>
      <div className="row plan-head">
        <h2>
          {index + 1}. {unit.label} 정답
        </h2>
        <div className="row">
          {canWrite && (
            <SaveStatus
              state={ink.saveState}
              detail={ink.pendingCount ? `미전송 ${ink.pendingCount}` : undefined}
            />
          )}
          {editable &&
            (unit.answerMode === 'HANDWRITTEN' ? (
              <button disabled={busy !== null} onClick={() => onMode('TEACHER_DIRECT')}>
                강사 직접 확인으로
              </button>
            ) : (
              <button disabled={busy !== null} onClick={() => onMode('HANDWRITTEN')}>
                손글씨 정답으로
              </button>
            ))}
        </div>
      </div>
      {canWrite && (
        <div className="toolbar">
          <button className={tool === 'PEN' ? 'active' : ''} onClick={() => setTool('PEN')}>
            펜
          </button>
          <button className={tool === 'ERASER' ? 'active' : ''} onClick={() => setTool('ERASER')}>
            지우개(획)
          </button>
          <span className="sep" />
          {COLORS.map((c) => (
            <button
              key={c}
              className={`swatch ${color === c ? 'active' : ''}`}
              style={{ background: c }}
              onClick={() => {
                setColor(c);
                setTool('PEN');
              }}
              aria-label={`색 ${c}`}
            />
          ))}
          <span className="sep" />
          <label className="muted small">
            굵기{' '}
            <input
              type="range"
              min={2}
              max={12}
              value={width}
              onChange={(e) => setWidth(Number(e.target.value))}
            />
          </label>
          <span className="sep" />
          <button onClick={ink.undo} disabled={!ink.canUndo}>
            ↶
          </button>
          <button onClick={ink.redo} disabled={!ink.canRedo}>
            ↷
          </button>
        </div>
      )}
      {unit.answerMode === 'TEACHER_DIRECT' && (
        <p className="muted small">
          이 단위는 강사가 직접 확인합니다. 학생은 ‘다 풀었어요’ 뒤 스스로 맞았는지 표시합니다.
        </p>
      )}
      {ink.error && <p className="error">{ink.error}</p>}
      {!ink.ready ? (
        <p className="muted">정답 문서 불러오는 중…</p>
      ) : (
        <InkCanvas
          logicalWidth={unit.logicalWidth}
          logicalHeight={unit.logicalHeight}
          backgroundUrl={bgUrl}
          strokes={ink.strokes}
          tool={tool}
          style={style}
          readOnly={!canWrite}
          onStroke={ink.addStroke}
          onErase={ink.eraseStrokes}
          maxWidth={900}
          maxHeight="calc(100vh - 260px)"
        />
      )}
    </>
  );
}

type AddMode = 'PAGE' | 'GROUP';

/** 단위 추가: 교재 페이지(pdf.js 렌더 → 업로드) 또는 크롭 문항 묶음(이미지 세로 합성 → 업로드). */
function AddUnitPanel({
  versionId,
  busy,
  setBusy,
  setError,
  onAdded,
}: {
  versionId: string;
  busy: string | null;
  setBusy: (b: string | null) => void;
  setError: (e: string | null) => void;
  onAdded: (d: BlockVersionDto) => void;
}) {
  const [mode, setMode] = useState<AddMode>('PAGE');
  const [books, setBooks] = useState<TextbookDto[]>([]);
  const [textbookId, setTextbookId] = useState('');
  const [pages, setPages] = useState('1');
  const [rotation, setRotation] = useState<0 | 90 | 180 | 270>(0);
  const [progress, setProgress] = useState<string | null>(null);
  const [sources, setSources] = useState<ProblemSourceListItemDto[]>([]);
  const [picked, setPicked] = useState<string[]>([]);
  const [groupLabel, setGroupLabel] = useState('');

  useEffect(() => {
    api<{ textbooks: TextbookDto[] }>('GET', '/textbooks')
      .then((r) => {
        setBooks(r.textbooks);
        // 함수형 갱신: 응답이 두 번 오거나(StrictMode) 늦게 와도 사용자가 이미 고른 교재를 덮어쓰지 않는다
        setTextbookId((cur) => cur || r.textbooks[0]?.id || '');
      })
      .catch(() => undefined);
    // 최초 1회
  }, []);

  const book = books.find((b) => b.id === textbookId);
  const version = book?.versions.find((v) => v.pdfAssetStatus === 'READY') ?? null;

  useEffect(() => {
    if (mode !== 'GROUP') return;
    const params = new URLSearchParams();
    if (textbookId) params.set('textbookId', textbookId);
    let alive = true;
    api<{ problemSources: ProblemSourceListItemDto[] }>('GET', `/problem-sources?${params}`)
      .then((r) => alive && setSources(r.problemSources))
      .catch(() => alive && setSources([]));
    return () => {
      alive = false;
    };
  }, [mode, textbookId]);

  const pageList = useMemo(() => parsePages(pages, version?.pageCount ?? null), [pages, version]);

  const addPages = async () => {
    if (!version || pageList.length === 0) return;
    setBusy('addPages');
    setError(null);
    let doc: PDFDocumentProxy | null = null;
    try {
      doc = await openPdfFromUrl(await assetUrl(version.pdfAssetId));
      let last: BlockVersionDto | null = null;
      for (let i = 0; i < pageList.length; i++) {
        const pageIndex = pageList[i]!;
        setProgress(`${i + 1}/${pageList.length} · ${pageIndex + 1}쪽 렌더 중`);
        const probe = await renderPage(doc, pageIndex, 1, rotation);
        const scale = Math.min(4, PAGE_RENDER_WIDTH / probe.rotatedPt.width);
        const page = await renderPage(doc, pageIndex, scale, rotation);
        const blob = await canvasToPng(page.canvas);
        setProgress(`${i + 1}/${pageList.length} · ${pageIndex + 1}쪽 업로드 중`);
        const asset = await uploadAsset('PROBLEM_CROP', blob, {
          filename: `page-${pageIndex + 1}.png`,
        });
        last = await api<BlockVersionDto>('POST', `/block-versions/${versionId}/units`, {
          unitKind: 'PAGE',
          textbookVersionId: version.id,
          pageIndex,
          rotation,
          imageAssetId: asset.id,
          imageWidth: page.canvas.width,
          imageHeight: page.canvas.height,
        });
        onAdded(last);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : '페이지를 추가하지 못했습니다.');
    } finally {
      await closePdf(doc);
      setProgress(null);
      setBusy(null);
    }
  };

  const addGroup = async () => {
    const chosen = sources.filter((s) => picked.includes(s.id) && s.cropAssetId);
    if (chosen.length === 0 || !groupLabel.trim()) return;
    setBusy('addGroup');
    setError(null);
    try {
      setProgress('문항 이미지 합치는 중');
      const images: HTMLImageElement[] = [];
      for (const s of chosen) images.push(await loadImage(await assetUrl(s.cropAssetId!)));
      const width = Math.min(GROUP_WIDTH, Math.max(...images.map((im) => im.naturalWidth)));
      const heights = images.map((im) => Math.round((im.naturalHeight * width) / im.naturalWidth));
      const height = heights.reduce((a, b) => a + b, 0) + GROUP_GAP * (images.length - 1);
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, width, height);
      let y = 0;
      images.forEach((im, i) => {
        ctx.drawImage(im, 0, y, width, heights[i]!);
        y += heights[i]!;
        if (i < images.length - 1) {
          ctx.fillStyle = '#e3e9eb';
          ctx.fillRect(0, y + GROUP_GAP / 2 - 1, width, 2);
          y += GROUP_GAP;
        }
      });
      setProgress('업로드 중');
      const blob = await canvasToPng(canvas);
      const asset = await uploadAsset('PROBLEM_CROP', blob, { filename: 'group.png' });
      const d = await api<BlockVersionDto>('POST', `/block-versions/${versionId}/units`, {
        unitKind: 'GROUP',
        label: groupLabel.trim(),
        problemSourceIds: chosen.map((s) => s.id),
        imageAssetId: asset.id,
        imageWidth: width,
        imageHeight: height,
      });
      onAdded(d);
      setPicked([]);
      setGroupLabel('');
    } catch (e) {
      setError(e instanceof Error ? e.message : '묶음을 추가하지 못했습니다.');
    } finally {
      setProgress(null);
      setBusy(null);
    }
  };

  return (
    <aside className="panel set-add">
      <h2>단위 추가</h2>
      <div className="row">
        <button className={mode === 'PAGE' ? 'active' : ''} onClick={() => setMode('PAGE')}>
          교재 페이지
        </button>
        <button className={mode === 'GROUP' ? 'active' : ''} onClick={() => setMode('GROUP')}>
          크롭 문항 묶기
        </button>
      </div>
      <label className="field">
        <span>교재</span>
        <select
          value={textbookId}
          onChange={(e) => setTextbookId(e.target.value)}
          aria-label="교재 선택"
        >
          {books.map((b) => (
            <option key={b.id} value={b.id}>
              {b.title}
            </option>
          ))}
        </select>
      </label>
      {mode === 'PAGE' ? (
        <>
          <label className="field">
            <span>
              페이지 (예: 3 또는 2-4, 1,3,5)
              {version?.pageCount ? ` · 전체 ${version.pageCount}쪽` : ''}
            </span>
            <input
              value={pages}
              onChange={(e) => setPages(e.target.value)}
              aria-label="페이지 범위"
            />
          </label>
          <label className="field">
            <span>회전</span>
            <select
              value={rotation}
              onChange={(e) => setRotation(Number(e.target.value) as 0 | 90 | 180 | 270)}
            >
              <option value={0}>0°</option>
              <option value={90}>90°</option>
              <option value={180}>180°</option>
              <option value={270}>270°</option>
            </select>
          </label>
          <button
            className="primary wide"
            disabled={busy !== null || !version || pageList.length === 0}
            onClick={() => void addPages()}
          >
            {busy === 'addPages'
              ? (progress ?? '추가 중…')
              : `페이지 ${pageList.length}개를 단위로 추가`}
          </button>
          {!version && book && (
            <p className="muted small">이 교재의 PDF가 아직 준비되지 않았습니다.</p>
          )}
          <p className="muted small">
            페이지마다 단위 하나가 생깁니다. 학생은 한 페이지를 풀고 그 페이지의 정답으로
            채점합니다.
          </p>
        </>
      ) : (
        <>
          <label className="field">
            <span>묶음 이름</span>
            <input
              value={groupLabel}
              onChange={(e) => setGroupLabel(e.target.value)}
              placeholder="예: 문제 1~4"
              aria-label="묶음 이름"
            />
          </label>
          <ul className="source-list">
            {sources.map((s) => (
              <li key={s.id}>
                <label className="source-item">
                  <input
                    type="checkbox"
                    checked={picked.includes(s.id)}
                    onChange={(e) =>
                      setPicked((p) =>
                        e.target.checked ? [...p, s.id] : p.filter((x) => x !== s.id),
                      )
                    }
                  />
                  <span className="thumb">
                    {s.cropAssetId && <AssetImage assetId={s.cropAssetId} />}
                  </span>
                  <span className="body">
                    <strong>{s.blockTitle ?? '제목 없음'}</strong>
                    <span className="muted small"> p.{s.pageIndex + 1}</span>
                  </span>
                </label>
              </li>
            ))}
            {sources.length === 0 && (
              <li className="muted small">
                이 교재에서 크롭한 문항이 없습니다. 교재함에서 먼저 크롭하세요.
              </li>
            )}
          </ul>
          <button
            className="primary wide"
            disabled={busy !== null || picked.length === 0 || !groupLabel.trim()}
            onClick={() => void addGroup()}
          >
            {busy === 'addGroup'
              ? (progress ?? '추가 중…')
              : `문항 ${picked.length}개를 한 단위로 묶기`}
          </button>
          <p className="muted small">
            고른 문항 이미지가 선택 순서대로 한 필기 공간에 놓입니다. 채점은 묶음 전체 단위입니다.
          </p>
        </>
      )}
    </aside>
  );
}

/** "3", "2-4", "1,3,5" → 0-based 페이지 목록 (범위 밖 제외, 중복 제거, 최대 20) */
export function parsePages(input: string, pageCount: number | null): number[] {
  const out: number[] = [];
  for (const part of input.split(',')) {
    const t = part.trim();
    if (!t) continue;
    const m = t.match(/^(\d+)\s*-\s*(\d+)$/);
    if (m) {
      const a = Number(m[1]);
      const b = Number(m[2]);
      for (let n = Math.min(a, b); n <= Math.max(a, b); n++) out.push(n - 1);
    } else if (/^\d+$/.test(t)) out.push(Number(t) - 1);
  }
  const uniq = [...new Set(out)].filter((n) => n >= 0 && (pageCount === null || n < pageCount));
  return uniq.slice(0, 20);
}

function canvasToPng(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('이미지를 만들지 못했습니다.'))),
      'image/png',
    ),
  );
}

/**
 * 합성용 이미지는 캔버스에 그려야 하므로 CORS 응답이 필요하다. 같은 URL이 미리보기(<img>)로 먼저 캐시되면
 * CORS 헤더 없는 캐시가 재사용돼 실패하므로 캐시를 거치지 않고 blob으로 받는다.
 */
async function loadImage(url: string): Promise<HTMLImageElement> {
  const res = await fetch(url, { mode: 'cors', cache: 'no-store', credentials: 'omit' });
  if (!res.ok) throw new Error('문항 이미지를 불러오지 못했습니다.');
  const blob = await res.blob();
  const objectUrl = URL.createObjectURL(blob);
  try {
    return await new Promise<HTMLImageElement>((resolve, reject) => {
      const im = new Image();
      im.onload = () => resolve(im);
      im.onerror = () => reject(new Error('문항 이미지를 불러오지 못했습니다.'));
      im.src = objectUrl;
    });
  } finally {
    // 디코딩이 끝난 뒤 해제해도 그려진 이미지는 유지된다
    setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
  }
}
