import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import type { TextbookDto } from '@chakchak/contracts';
import { api } from '../api/client';
import { reportAssetFailure, uploadAsset, UploadError, type UploadProgress } from '../api/assets';
import { closePdf, openPdfFromFile, PdfOpenError } from '../pdf/engine';

type Stage =
  | { kind: 'idle' }
  | { kind: 'checking'; name: string }
  | { kind: 'uploading'; name: string; progress: UploadProgress }
  | { kind: 'registering'; name: string }
  | { kind: 'error'; message: string };

export function MaterialsPage() {
  const [books, setBooks] = useState<TextbookDto[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [stage, setStage] = useState<Stage>({ kind: 'idle' });
  const [title, setTitle] = useState('');
  const [grade, setGrade] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    try {
      const r = await api<{ textbooks: TextbookDto[] }>('GET', '/textbooks');
      setBooks(r.textbooks);
      setLoadError(null);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : '교재 목록을 불러오지 못했습니다.');
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  async function onUpload(file: File) {
    const name = file.name.replace(/\.pdf$/i, '');
    setStage({ kind: 'checking', name });
    let pageCount: number;
    try {
      // 업로드 전에 브라우저에서 먼저 연다: 암호·손상 PDF를 올리기 전에 거른다 (PDF-06)
      const doc = await openPdfFromFile(file);
      pageCount = doc.numPages;
      await closePdf(doc);
    } catch (e) {
      setStage({
        kind: 'error',
        message: e instanceof PdfOpenError ? e.message : 'PDF를 열지 못했습니다.',
      });
      return;
    }
    let assetId: string | undefined;
    try {
      const asset = await uploadAsset('TEXTBOOK_PDF', file, {
        filename: file.name,
        onProgress: (progress) => setStage({ kind: 'uploading', name, progress }),
      });
      assetId = asset.id;
      setStage({ kind: 'registering', name });
      await api<TextbookDto>(
        'POST',
        '/textbooks',
        {
          title: title.trim() || name,
          grade: grade.trim() || undefined,
          pdfAssetId: asset.id,
          pageCount,
        },
        { idempotencyKey: crypto.randomUUID() },
      );
      setStage({ kind: 'idle' });
      setTitle('');
      await load();
    } catch (e) {
      if (e instanceof UploadError && e.assetId) {
        void reportAssetFailure(e.assetId, e.message).catch(() => undefined);
      }
      void assetId;
      setStage({
        kind: 'error',
        message: e instanceof Error ? e.message : '업로드에 실패했습니다.',
      });
    }
  }

  const busy = stage.kind !== 'idle' && stage.kind !== 'error';

  return (
    <>
      <div className="topbar">
        <h1>PDF 교재함</h1>
      </div>

      <section className="panel upload-panel">
        <h2>교재 PDF 등록</h2>
        <p className="muted">
          PDF 80MB까지. 등록한 교재는 서버에 저장되어 다른 기기에서도 같은 교재함에 보입니다. 실제
          학원 교재를 올릴 때는 이용 범위를 확인하세요.
        </p>
        <div className="row">
          <input
            placeholder="교재 이름 (비우면 파일 이름)"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            disabled={busy}
          />
          <input
            placeholder="학년 (선택)"
            value={grade}
            onChange={(e) => setGrade(e.target.value)}
            disabled={busy}
            style={{ maxWidth: 140 }}
          />
          <input
            ref={fileRef}
            type="file"
            accept="application/pdf,.pdf"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (f) void onUpload(f);
            }}
          />
          <button className="primary" disabled={busy} onClick={() => fileRef.current?.click()}>
            PDF 선택해 등록
          </button>
        </div>
        {stage.kind === 'checking' && <p className="status">「{stage.name}」 PDF 확인 중…</p>}
        {stage.kind === 'uploading' && (
          <p className="status">
            「{stage.name}」 저장소에 올리는 중{' '}
            {stage.progress.phase === 'UPLOAD' ? `${stage.progress.percent}%` : ''}
            {stage.progress.phase === 'VERIFY' && ' · 서버 검증 중'}
          </p>
        )}
        {stage.kind === 'registering' && <p className="status">「{stage.name}」 교재 등록 중…</p>}
        {stage.kind === 'error' && (
          <p className="error" role="alert">
            {stage.message}
          </p>
        )}
      </section>

      <section className="panel">
        <h2>등록된 교재</h2>
        {loadError && <p className="error">{loadError}</p>}
        {books === null && !loadError && <p className="muted">불러오는 중…</p>}
        {books && books.length === 0 && <p className="muted">아직 등록된 교재가 없습니다.</p>}
        {books && books.length > 0 && (
          <table className="table">
            <thead>
              <tr>
                <th>교재</th>
                <th>학년</th>
                <th>버전</th>
                <th>페이지</th>
                <th>크롭한 문제</th>
                <th>상태</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {books.map((b) => {
                const v = b.versions[0];
                return (
                  <tr key={b.id}>
                    <td>
                      <strong>{b.title}</strong>
                    </td>
                    <td>{b.grade ?? '-'}</td>
                    <td>v{v?.version ?? '-'}</td>
                    <td>{v?.pageCount ?? '-'}</td>
                    <td>{b.versions.reduce((n, x) => n + x.cropCount, 0)}</td>
                    <td>
                      {v?.pdfAssetStatus === 'READY' ? (
                        <span className="badge ok">사용 가능</span>
                      ) : (
                        <span className="badge warn">{v?.pdfAssetStatus ?? '-'}</span>
                      )}
                    </td>
                    <td>
                      {v && v.pdfAssetStatus === 'READY' && (
                        <Link className="btn" to={`/teacher/materials/${b.id}`}>
                          크롭 작업실 열기
                        </Link>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
}
