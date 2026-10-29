import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import type { BlockListItemDto, TextbookDto } from '@chakchak/contracts';
import { api } from '../api/client';
import { AssetImage } from '../components/AssetImage';

const KIND_LABEL: Record<string, string> = {
  CONCEPT: '개념 설명',
  VIDEO: '동영상',
  SINGLE_PROBLEM: '한 문제',
  INDEPENDENT_SET: '독립 문제',
};

export function BlocksPage() {
  const [blocks, setBlocks] = useState<BlockListItemDto[] | null>(null);
  const [books, setBooks] = useState<TextbookDto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [kind, setKind] = useState('');
  const [status, setStatus] = useState('');
  const [textbookId, setTextbookId] = useState('');
  const [q, setQ] = useState('');
  const [debouncedQ, setDebouncedQ] = useState('');

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQ(q.trim()), 250);
    return () => clearTimeout(t);
  }, [q]);

  useEffect(() => {
    api<{ textbooks: TextbookDto[] }>('GET', '/textbooks')
      .then((r) => setBooks(r.textbooks))
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    const params = new URLSearchParams();
    if (kind) params.set('kind', kind);
    if (status) params.set('status', status);
    if (textbookId) params.set('textbookId', textbookId);
    if (debouncedQ) params.set('q', debouncedQ);
    let alive = true;
    api<{ blocks: BlockListItemDto[] }>('GET', `/blocks${params.size ? `?${params}` : ''}`)
      .then((r) => alive && setBlocks(r.blocks))
      .catch((e) => alive && setError(e instanceof Error ? e.message : '불러오지 못했습니다.'));
    return () => {
      alive = false;
    };
  }, [kind, status, textbookId, debouncedQ]);

  return (
    <>
      <div className="topbar">
        <h1>블록 보관함</h1>
        <div className="row">
          <Link className="btn" to="/teacher/materials">
            교재에서 문제 만들기
          </Link>
          <Link className="btn" to="/teacher/blocks/new/CONCEPT">
            개념 설명 블록
          </Link>
          <Link className="btn" to="/teacher/blocks/new/VIDEO">
            동영상 블록
          </Link>
          <Link className="btn" to="/teacher/blocks/new/INDEPENDENT_SET">
            독립 문제 세트
          </Link>
        </div>
      </div>
      <section className="panel">
        <div className="row filters">
          <input placeholder="이름·교재 검색" value={q} onChange={(e) => setQ(e.target.value)} />
          <select value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="">모든 종류</option>
            <option value="SINGLE_PROBLEM">한 문제</option>
            <option value="CONCEPT">개념 설명</option>
            <option value="VIDEO">동영상</option>
            <option value="INDEPENDENT_SET">독립 문제</option>
          </select>
          <select value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">초안+게시</option>
            <option value="DRAFT">초안만</option>
            <option value="PUBLISHED">게시만</option>
          </select>
          <select value={textbookId} onChange={(e) => setTextbookId(e.target.value)}>
            <option value="">모든 교재</option>
            {books.map((b) => (
              <option key={b.id} value={b.id}>
                {b.title}
              </option>
            ))}
          </select>
        </div>
        {error && <p className="error">{error}</p>}
        {blocks === null && !error && <p className="muted">불러오는 중…</p>}
        {blocks && blocks.length === 0 && (
          <p className="muted">
            블록이 없습니다. 교재함에서 PDF를 크롭하면 한 문제 블록 초안이 만들어지고, 위 버튼으로
            개념 설명·동영상·독립 문제 세트 블록을 만들 수 있습니다.
          </p>
        )}
        <div className="block-grid">
          {blocks?.map((b) => {
            const v = b.latestVersion;
            const answerOk =
              b.answerSummary.ready + b.answerSummary.teacherDirect >= b.answerSummary.total;
            return (
              <Link key={b.templateId} to={`/teacher/blocks/${v.id}`} className="block-card">
                <div className="thumb">
                  {b.thumbnailAssetId ? (
                    <AssetImage assetId={b.thumbnailAssetId} />
                  ) : (
                    <span className="muted">{KIND_LABEL[b.kind]}</span>
                  )}
                </div>
                <div className="body">
                  <strong>{b.title}</strong>
                  <div className="muted small">
                    {KIND_LABEL[b.kind]}
                    {b.source && ` · ${b.source.textbookTitle} p.${b.source.pageIndex + 1}`}
                  </div>
                  <div className="badges">
                    <span className={`badge ${v.status === 'PUBLISHED' ? 'ok' : 'draft'}`}>
                      {v.status === 'PUBLISHED' ? `게시 v${v.version}` : `초안 v${v.version}`}
                    </span>
                    {v.status === 'DRAFT' && (
                      <span className={`badge ${answerOk ? 'ok' : 'warn'}`}>
                        {answerOk
                          ? b.answerSummary.teacherDirect
                            ? '강사 직접 확인'
                            : '정답 있음'
                          : '정답 없음'}
                      </span>
                    )}
                    {v.status === 'DRAFT' && b.publishedVersionId && (
                      <span className="badge">이전 게시본 있음</span>
                    )}
                  </div>
                </div>
              </Link>
            );
          })}
        </div>
      </section>
    </>
  );
}
