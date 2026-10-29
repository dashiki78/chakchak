import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import type { BlockVersionDto, ConceptConfig, VideoConfig, VideoSource } from '@chakchak/contracts';
import { api } from '../api/client';
import { uploadAsset, UploadError, type UploadProgress } from '../api/assets';
import { VideoPlayer } from '../components/VideoPlayer';

/** 개념 설명·동영상 블록 편집기 (M3-2). 한 문제 블록 편집은 BlockEditorPage. */
export function ConfigBlockEditor({
  dto,
  onChanged,
}: {
  dto: BlockVersionDto;
  onChanged: (d: BlockVersionDto) => void;
}) {
  const navigate = useNavigate();
  const [title, setTitle] = useState(dto.title);
  const [concept, setConcept] = useState<ConceptConfig>(() => conceptOf(dto.config));
  const [video, setVideo] = useState<VideoConfig>(() => videoOf(dto.config));
  const [ytInput, setYtInput] = useState('');
  const [upload, setUpload] = useState<UploadProgress | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<string | null>(null);

  useEffect(() => {
    setTitle(dto.title);
    setConcept(conceptOf(dto.config));
    setVideo(videoOf(dto.config));
  }, [dto]);

  const editable = dto.status === 'DRAFT';
  const dirty =
    title.trim() !== dto.title ||
    (dto.kind === 'CONCEPT'
      ? JSON.stringify(concept) !== JSON.stringify(conceptOf(dto.config))
      : JSON.stringify(video) !== JSON.stringify(videoOf(dto.config)));

  async function run(label: string, fn: () => Promise<void>) {
    setBusy(label);
    setError(null);
    setNotice(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : '실패했습니다.');
    } finally {
      setBusy(null);
    }
  }

  const save = async (): Promise<BlockVersionDto> => {
    const r = await api<BlockVersionDto>('PATCH', `/block-versions/${dto.id}`, {
      title: title.trim(),
      config: dto.kind === 'CONCEPT' ? concept : video,
      expectedRevision: dto.revision,
    });
    onChanged(r);
    setSavedAt(new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' }));
    return r;
  };

  const publish = () =>
    run('publish', async () => {
      const cur = dirty ? await save() : dto;
      const r = await api<BlockVersionDto>(
        'POST',
        `/block-versions/${dto.id}/publish`,
        { expectedRevision: cur.revision },
        { idempotencyKey: crypto.randomUUID() },
      );
      onChanged(r);
      setNotice('게시했습니다. 이제 수업계획에 넣을 수 있습니다.');
    });

  const revise = () =>
    run('revise', async () => {
      const r = await api<BlockVersionDto>('POST', `/block-versions/${dto.id}/revise`, undefined, {
        idempotencyKey: crypto.randomUUID(),
      });
      navigate(`/teacher/blocks/${r.id}`);
    });

  const pickFile = (file: File) =>
    run('upload', async () => {
      try {
        const asset = await uploadAsset('VIDEO', file, {
          filename: file.name,
          onProgress: setUpload,
        });
        setVideo((v) => ({ ...v, source: { type: 'ASSET', assetId: asset.id } }));
        setNotice('영상 업로드와 검증이 끝났습니다. 저장을 눌러 블록에 연결하세요.');
      } catch (e) {
        throw new Error(e instanceof UploadError ? e.message : '영상을 올리지 못했습니다.');
      } finally {
        setUpload(null);
      }
    });

  const applyYoutube = () => {
    const id = parseYouTubeId(ytInput.trim());
    if (!id) {
      setError('YouTube 주소 또는 11자리 영상 ID를 넣어 주세요.');
      return;
    }
    setError(null);
    setVideo((v) => ({ ...v, source: { type: 'YOUTUBE', videoId: id } }));
  };

  return (
    <div className="editor">
      <div className="topbar">
        <div>
          {editable ? (
            <input
              className="title-input"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              aria-label="블록 이름"
            />
          ) : (
            <h1>{dto.title}</h1>
          )}
          <div className="muted small">
            {dto.kind === 'CONCEPT' ? '개념 설명' : '동영상'} ·{' '}
            {dto.status === 'PUBLISHED' ? `게시 v${dto.version}` : `초안 v${dto.version}`}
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
            <span className="muted small plan-save-state" data-dirty={dirty}>
              {dirty ? '저장되지 않은 변경' : savedAt ? `서버 저장됨 ${savedAt}` : ''}
            </span>
          )}
          <Link className="btn" to="/teacher/blocks">
            보관함
          </Link>
        </div>
      </div>

      <div className="editor-grid">
        <section className="panel">
          {dto.kind === 'CONCEPT' ? (
            <>
              <h2>개념 설명</h2>
              <p className="muted small">
                수업 중 강사가 ‘설명 시작’·‘설명 끝’을 눌러 진행을 기록합니다. 학생이 눌러서 끝나지
                않습니다.
              </p>
              <label className="field">
                <span>강사 메모 (학생에게 보이지 않음)</span>
                <textarea
                  rows={6}
                  value={concept.teacherNotes}
                  disabled={!editable}
                  onChange={(e) => setConcept({ ...concept, teacherNotes: e.target.value })}
                  placeholder="예: 일차방정식의 뜻, 등식의 성질 4가지, 이항 예시 2개"
                />
              </label>
              <label className="field">
                <span>학생 화면 안내 (선택)</span>
                <textarea
                  rows={3}
                  value={concept.studentNotes}
                  disabled={!editable}
                  onChange={(e) => setConcept({ ...concept, studentNotes: e.target.value })}
                  placeholder="예: 교재 24쪽을 펴고 기다리세요"
                />
              </label>
            </>
          ) : (
            <>
              <h2>동영상</h2>
              {editable && (
                <div className="video-sources">
                  <label className="field">
                    <span>영상 파일 올리기 (MP4·WebM, 최대 500MB)</span>
                    <input
                      type="file"
                      accept="video/mp4,video/webm"
                      disabled={busy !== null}
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) void pickFile(f);
                        e.target.value = '';
                      }}
                    />
                    {upload && (
                      <span className="status">
                        {upload.phase === 'UPLOAD'
                          ? `올리는 중 ${upload.percent}%`
                          : upload.phase === 'VERIFY'
                            ? '서버 검증 중…'
                            : '준비 중…'}
                      </span>
                    )}
                  </label>
                  <div className="field">
                    <span>또는 YouTube 주소</span>
                    <div className="row">
                      <input
                        value={ytInput}
                        onChange={(e) => setYtInput(e.target.value)}
                        placeholder="https://www.youtube.com/watch?v=..."
                      />
                      <button onClick={applyYoutube} disabled={!ytInput.trim()}>
                        사용
                      </button>
                    </div>
                  </div>
                </div>
              )}
              <dl className="kv">
                <dt>영상</dt>
                <dd>
                  {video.source === null
                    ? '없음 (게시하려면 영상이 필요합니다)'
                    : video.source.type === 'ASSET'
                      ? '업로드한 파일'
                      : `YouTube ${video.source.videoId}`}
                </dd>
              </dl>
              <div className="row">
                <label className="field">
                  <span>시작 지점(초)</span>
                  <input
                    type="number"
                    min={0}
                    disabled={!editable}
                    value={video.startSec}
                    onChange={(e) =>
                      setVideo({ ...video, startSec: Math.max(0, Number(e.target.value) || 0) })
                    }
                  />
                </label>
                <label className="field">
                  <span>끝 지점(초, 비우면 끝까지)</span>
                  <input
                    type="number"
                    min={1}
                    disabled={!editable}
                    value={video.endSec ?? ''}
                    onChange={(e) =>
                      setVideo({
                        ...video,
                        endSec: e.target.value === '' ? null : Math.max(1, Number(e.target.value)),
                      })
                    }
                  />
                </label>
              </div>
              <label className="field">
                <span>학생 화면 안내 (선택)</span>
                <textarea
                  rows={2}
                  value={video.studentNotes}
                  disabled={!editable}
                  onChange={(e) => setVideo({ ...video, studentNotes: e.target.value })}
                  placeholder="예: 3분 20초의 예제는 공책에 따라 쓰세요"
                />
              </label>
              {video.source && (
                <div className="video-preview">
                  <span className="muted small">미리보기</span>
                  <VideoPlayer
                    source={video.source as VideoSource}
                    startSec={video.startSec}
                    endSec={video.endSec}
                    compact
                  />
                </div>
              )}
            </>
          )}
        </section>

        <aside className="editor-side">
          <section className="panel">
            <h2>저장과 게시</h2>
            <dl className="kv">
              <dt>상태</dt>
              <dd>
                {dto.status === 'PUBLISHED'
                  ? `게시됨 (${new Date(dto.publishedAt!).toLocaleString('ko-KR')})`
                  : '초안'}
              </dd>
            </dl>
            {editable && (
              <>
                <button
                  className="wide"
                  disabled={busy !== null || !dirty || !title.trim()}
                  onClick={() => void run('save', async () => void (await save()))}
                >
                  {busy === 'save' ? '저장 중…' : '초안 저장'}
                </button>
                <button
                  className="primary wide"
                  disabled={
                    busy !== null || !title.trim() || (dto.kind === 'VIDEO' && !video.source)
                  }
                  onClick={() => void publish()}
                >
                  {busy === 'publish' ? '게시 중…' : dirty ? '저장 후 게시' : '게시'}
                </button>
                {dto.kind === 'VIDEO' && !video.source && (
                  <p className="warn-box">
                    영상 파일 또는 YouTube 주소가 있어야 게시할 수 있습니다.
                  </p>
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
            {error && <p className="error">{error}</p>}
          </section>
        </aside>
      </div>
    </div>
  );
}

function conceptOf(config: Record<string, unknown>): ConceptConfig {
  return {
    teacherNotes: typeof config.teacherNotes === 'string' ? config.teacherNotes : '',
    studentNotes: typeof config.studentNotes === 'string' ? config.studentNotes : '',
  };
}

function videoOf(config: Record<string, unknown>): VideoConfig {
  const src = config.source as VideoSource | null | undefined;
  return {
    source: src && typeof src === 'object' && 'type' in src ? src : null,
    startSec: typeof config.startSec === 'number' ? config.startSec : 0,
    endSec: typeof config.endSec === 'number' ? config.endSec : null,
    studentNotes: typeof config.studentNotes === 'string' ? config.studentNotes : '',
  };
}

/** watch?v=, youtu.be/, shorts/, embed/ 또는 ID 그대로 */
export function parseYouTubeId(input: string): string | null {
  if (/^[A-Za-z0-9_-]{11}$/.test(input)) return input;
  try {
    const u = new URL(input);
    const v = u.searchParams.get('v');
    if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return v;
    const m = u.pathname.match(/\/(?:embed|shorts|v)\/([A-Za-z0-9_-]{11})/);
    if (m) return m[1]!;
    if (u.hostname.endsWith('youtu.be')) {
      const id = u.pathname.slice(1, 12);
      if (/^[A-Za-z0-9_-]{11}$/.test(id)) return id;
    }
  } catch {
    return null;
  }
  return null;
}
