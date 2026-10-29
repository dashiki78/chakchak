import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import type { BlockVersionDto, StrokeStyle, UnitDto } from '@chakchak/contracts';
import { api, ApiError } from '../api/client';
import { assetUrl } from '../api/assets';
import { SaveStatus } from '../components/SaveStatus';
import { InkCanvas, type InkTool } from '../ink/InkCanvas';
import { useInkDocument } from '../ink/useInkDocument';
import { ConfigBlockEditor } from './ConfigBlockEditor';
import { SetBlockEditor } from './SetBlockEditor';

const PEN: StrokeStyle = { tool: 'PEN', color: '#b3261e', width: 4 };
const COLORS = ['#b3261e', '#172b35', '#087f75', '#1d4ed8'];

export function BlockEditorPage() {
  const { versionId = '' } = useParams();
  const navigate = useNavigate();
  const [dto, setDto] = useState<BlockVersionDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [bgUrl, setBgUrl] = useState<string | null>(null);
  const [tool, setTool] = useState<InkTool>('PEN');
  const [color, setColor] = useState(PEN.color);
  const [width, setWidth] = useState(PEN.width);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState('');

  const unit: UnitDto | undefined = dto?.units[0];
  const ink = useInkDocument(unit?.answer.inkDocumentId ?? null, unit?.answer.layerId ?? null);
  const editable = dto?.status === 'DRAFT' && (ink.snapshot?.writable ?? false);

  const load = useCallback(async () => {
    try {
      const d = await api<BlockVersionDto>('GET', `/block-versions/${versionId}`);
      setDto(d);
      setTitleDraft(d.title);
      setError(null);
      const bg = d.units[0]?.backgroundAssetId;
      if (bg) setBgUrl(await assetUrl(bg));
    } catch (e) {
      setError(e instanceof Error ? e.message : '블록을 불러오지 못했습니다.');
    }
  }, [versionId]);
  useEffect(() => {
    void load();
  }, [load]);

  const hasStrokes = ink.strokes.length > 0;

  async function run(label: string, fn: () => Promise<void>) {
    setBusy(label);
    setNotice(null);
    try {
      await fn();
    } catch (e) {
      setNotice(e instanceof ApiError || e instanceof Error ? e.message : '실패했습니다.');
    } finally {
      setBusy(null);
    }
  }

  const publish = (teacherDirect: boolean) =>
    run('publish', async () => {
      if (!dto || !unit) return;
      await ink.flush();
      if (ink.pendingCount > 0)
        throw new Error('정답 획이 아직 서버에 저장되지 않았습니다. 잠시 후 다시 시도하세요.');
      let current = await api<BlockVersionDto>('GET', `/block-versions/${dto.id}`);
      if (teacherDirect && unit.answerMode !== 'TEACHER_DIRECT') {
        await api('PUT', `/block-versions/${dto.id}/units/${unit.id}/answer`, {
          mode: 'TEACHER_DIRECT',
        });
        current = await api<BlockVersionDto>('GET', `/block-versions/${dto.id}`);
      }
      const r = await api<BlockVersionDto>(
        'POST',
        `/block-versions/${dto.id}/publish`,
        { expectedRevision: current.revision },
        { idempotencyKey: crypto.randomUUID() },
      );
      setDto(r);
      setNotice('게시했습니다. 이 버전의 정답은 더 이상 바뀌지 않습니다.');
    });

  const setMode = (mode: 'HANDWRITTEN' | 'TEACHER_DIRECT') =>
    run('mode', async () => {
      if (!dto || !unit) return;
      await api('PUT', `/block-versions/${dto.id}/units/${unit.id}/answer`, { mode });
      await load();
    });

  const revise = () =>
    run('revise', async () => {
      if (!dto) return;
      const r = await api<BlockVersionDto>('POST', `/block-versions/${dto.id}/revise`, undefined, {
        idempotencyKey: crypto.randomUUID(),
      });
      navigate(`/teacher/blocks/${r.id}`);
    });

  const rename = () =>
    run('rename', async () => {
      if (!dto || titleDraft.trim() === dto.title) return;
      const r = await api<BlockVersionDto>('PATCH', `/block-versions/${dto.id}`, {
        title: titleDraft.trim(),
        expectedRevision: dto.revision,
      });
      setDto(r);
    });

  if (error)
    return (
      <section className="panel">
        <p className="error">{error}</p>
        <Link to="/teacher/blocks">보관함으로</Link>
      </section>
    );
  if (dto && (dto.kind === 'CONCEPT' || dto.kind === 'VIDEO'))
    return <ConfigBlockEditor dto={dto} onChanged={setDto} />;
  if (dto && dto.kind === 'INDEPENDENT_SET') return <SetBlockEditor dto={dto} onChanged={setDto} />;
  if (!dto || !unit) return <p className="muted">불러오는 중…</p>;

  return (
    <div className="editor">
      <div className="topbar">
        <div>
          {dto.status === 'DRAFT' ? (
            <input
              className="title-input"
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
              onBlur={() => void rename()}
              onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
              aria-label="블록 이름"
            />
          ) : (
            <h1>{dto.title}</h1>
          )}
          <div className="muted small">
            {dto.status === 'PUBLISHED' ? `게시 v${dto.version}` : `초안 v${dto.version}`}
            {dto.source && ` · ${dto.source.textbookTitle} p.${dto.source.pageIndex + 1}`}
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
            <SaveStatus
              state={ink.saveState}
              detail={ink.pendingCount ? `미전송 ${ink.pendingCount}` : undefined}
            />
          )}
          <Link className="btn" to="/teacher/blocks">
            보관함
          </Link>
        </div>
      </div>

      <div className="editor-grid">
        <section className="panel editor-canvas">
          {editable && (
            <div className="toolbar">
              <button className={tool === 'PEN' ? 'active' : ''} onClick={() => setTool('PEN')}>
                펜
              </button>
              <button
                className={tool === 'ERASER' ? 'active' : ''}
                onClick={() => setTool('ERASER')}
              >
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
                ↶ 실행 취소
              </button>
              <button onClick={ink.redo} disabled={!ink.canRedo}>
                ↷ 다시 실행
              </button>
            </div>
          )}
          {ink.error && <p className="error">{ink.error}</p>}
          {ink.loading && <p className="muted">정답 문서 불러오는 중…</p>}
          {!ink.loading && (
            <InkCanvas
              logicalWidth={unit.logicalWidth}
              logicalHeight={unit.logicalHeight}
              backgroundUrl={bgUrl}
              strokes={ink.strokes}
              tool={tool}
              style={{ tool: 'PEN', color, width }}
              readOnly={!editable}
              onStroke={ink.addStroke}
              onErase={ink.eraseStrokes}
              maxWidth={1100}
            />
          )}
          <p className="muted small">
            {editable
              ? '문제 이미지 위에 펜으로 정답을 씁니다. 원본 이미지는 바뀌지 않습니다. 획은 자동으로 서버에 저장되며 상태 표시가 ‘서버 저장됨’일 때만 저장이 끝난 것입니다.'
              : dto.status === 'PUBLISHED'
                ? '게시된 정답은 읽기 전용입니다. 바꾸려면 새 버전을 만드세요. 기존 배정은 이 버전을 그대로 씁니다.'
                : ''}
          </p>
        </section>

        <aside className="editor-side">
          <section className="panel">
            <h2>정답과 게시</h2>
            <dl className="kv">
              <dt>정답 방식</dt>
              <dd>
                {unit.answerMode === 'HANDWRITTEN' ? '손글씨 정답(자가채점)' : '강사 직접 확인'}
              </dd>
              <dt>정답 획</dt>
              <dd>{hasStrokes ? `${ink.strokes.length}개` : '없음'}</dd>
              <dt>상태</dt>
              <dd>
                {dto.status === 'PUBLISHED'
                  ? `게시됨 (${new Date(dto.publishedAt!).toLocaleString('ko-KR')})`
                  : '초안'}
              </dd>
              <dt>이미지 크기</dt>
              <dd>
                {unit.logicalWidth} × {unit.logicalHeight}
              </dd>
            </dl>
            {dto.status === 'DRAFT' && (
              <>
                {unit.answerMode === 'HANDWRITTEN' && !hasStrokes && (
                  <p className="warn-box">
                    정답이 없습니다. 자가채점용으로 게시하려면 정답을 쓰거나, 강사가 직접 확인하는
                    문제로 게시하세요.
                  </p>
                )}
                {unit.answerMode === 'HANDWRITTEN' ? (
                  <button
                    className="primary wide"
                    disabled={busy !== null || !hasStrokes}
                    onClick={() => void publish(false)}
                  >
                    {busy === 'publish' ? '게시 중…' : '정답과 함께 게시'}
                  </button>
                ) : (
                  <button
                    className="primary wide"
                    disabled={busy !== null}
                    onClick={() => void publish(true)}
                  >
                    {busy === 'publish' ? '게시 중…' : '강사 직접 확인으로 게시'}
                  </button>
                )}
                {unit.answerMode === 'HANDWRITTEN' ? (
                  <button
                    className="wide"
                    disabled={busy !== null}
                    onClick={() => void setMode('TEACHER_DIRECT')}
                  >
                    강사 직접 확인 문제로 바꾸기
                  </button>
                ) : (
                  <button
                    className="wide"
                    disabled={busy !== null}
                    onClick={() => void setMode('HANDWRITTEN')}
                  >
                    손글씨 정답 문제로 바꾸기
                  </button>
                )}
              </>
            )}
            {dto.status === 'PUBLISHED' && (
              <button
                className="primary wide"
                disabled={busy !== null}
                onClick={() => void revise()}
              >
                {busy === 'revise' ? '만드는 중…' : '수정용 새 버전 만들기'}
              </button>
            )}
            {notice && <p className="status">{notice}</p>}
          </section>
          <section className="panel">
            <h2>원본 연결</h2>
            {dto.source ? (
              <dl className="kv">
                <dt>교재</dt>
                <dd>
                  {dto.source.textbookTitle} (v{dto.source.textbookVersion})
                </dd>
                <dt>페이지</dt>
                <dd>
                  {dto.source.pageIndex + 1}
                  {dto.source.printedPageLabel && ` (인쇄 ${dto.source.printedPageLabel})`}
                </dd>
                <dt>회전</dt>
                <dd>{dto.source.rotation}°</dd>
                <dt>영역</dt>
                <dd>
                  x {dto.source.rect.x.toFixed(3)}, y {dto.source.rect.y.toFixed(3)}, w{' '}
                  {dto.source.rect.width.toFixed(3)}, h {dto.source.rect.height.toFixed(3)}
                </dd>
              </dl>
            ) : (
              <p className="muted small">원본 없음</p>
            )}
          </section>
        </aside>
      </div>
    </div>
  );
}
