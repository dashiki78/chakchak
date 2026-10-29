import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import type { BlockVersionDto } from '@chakchak/contracts';
import { api } from '../api/client';

/** 개념 설명·동영상 블록 초안 만들기. 만든 뒤 편집기로 이동한다. 한 문제 블록은 교재함에서 크롭으로 만든다. */
export function NewBlockPage() {
  const { kind = '' } = useParams();
  const navigate = useNavigate();
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const valid = kind === 'CONCEPT' || kind === 'VIDEO' || kind === 'INDEPENDENT_SET';

  const create = async (ev: FormEvent) => {
    ev.preventDefault();
    if (!valid || !title.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api<BlockVersionDto>(
        'POST',
        '/blocks',
        { kind, title: title.trim() },
        { idempotencyKey: crypto.randomUUID() },
      );
      navigate(`/teacher/blocks/${r.id}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : '블록을 만들지 못했습니다.');
      setBusy(false);
    }
  };

  if (!valid)
    return (
      <section className="panel">
        <p className="error">알 수 없는 블록 종류입니다.</p>
        <Link to="/teacher/blocks">보관함으로</Link>
      </section>
    );
  return (
    <>
      <div className="topbar">
        <h1>
          {kind === 'CONCEPT'
            ? '개념 설명 블록 만들기'
            : kind === 'VIDEO'
              ? '동영상 블록 만들기'
              : '독립 문제 세트 만들기'}
        </h1>
        <Link className="btn" to="/teacher/blocks">
          보관함
        </Link>
      </div>
      <section className="panel" style={{ maxWidth: 560 }}>
        <form onSubmit={(e) => void create(e)}>
          <label className="field">
            <span>블록 이름</span>
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={
                kind === 'CONCEPT'
                  ? '예: 일차방정식의 뜻'
                  : kind === 'VIDEO'
                    ? '예: 이항 설명 영상 (3분)'
                    : '예: 일차방정식 프린트 1'
              }
              autoFocus
              required
            />
          </label>
          {error && <p className="error">{error}</p>}
          <button className="primary" type="submit" disabled={busy || !title.trim()}>
            {busy ? '만드는 중…' : '만들고 편집하기'}
          </button>
        </form>
        <p className="muted small">
          {kind === 'CONCEPT'
            ? '개념 설명은 강사가 직접 설명하는 시간입니다. 수업 중 계획 화면에서 설명 시작·끝을 기록합니다.'
            : kind === 'VIDEO'
              ? '영상 파일(MP4)을 올리거나 YouTube 주소를 넣고, 보여 줄 구간을 정합니다.'
              : '교재 페이지나 크롭 문항을 순서대로 단위로 묶고, 단위마다 정답을 씁니다. 학생은 단위별로 풀고 채점합니다.'}
        </p>
      </section>
    </>
  );
}
