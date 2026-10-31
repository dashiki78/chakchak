import { useEffect, useState } from 'react';
import type {
  BlockListItemDto,
  FallbackCandidateDto,
  FallbackPolicyDto,
  UpdateFallbackPolicyRequest,
} from '@chakchak/contracts';
import { api } from '../api/client';

interface DraftCandidate {
  key: string;
  blockVersionId: string;
  title: string;
  kind: string;
  unitCount: number;
  teacherVerifiedPriorLearning: boolean;
  rangeTag: string;
  eligibleUnits: number | null;
}

function fromDto(c: FallbackCandidateDto): DraftCandidate {
  return {
    key: c.id,
    blockVersionId: c.blockVersionId,
    title: c.title,
    kind: c.kind,
    unitCount: c.unitCount,
    teacherVerifiedPriorLearning: c.teacherVerifiedPriorLearning,
    rangeTag: c.rangeTag ?? '',
    eligibleUnits: c.eligibleUnits,
  };
}

/**
 * 대체학습 설정 (02 §7 사전 설정, 03 §5). 학생별 계획에 기학습 범위의 게시된 문제 블록을 순서대로 후보로 두고,
 * ‘이미 학습한 범위임을 확인’한 후보만 배정에 쓴다. 자동 배정은 질문·확인 대기로 독립 진행이 멈출 때만 켜진 경우 일어난다.
 * 계획 게시 여부와 무관하게 저장할 수 있다.
 */
export function FallbackPanel({
  planId,
  policy,
  editable,
  onSaved,
}: {
  planId: string;
  policy: FallbackPolicyDto;
  editable: boolean;
  onSaved: (p: FallbackPolicyDto) => void;
}) {
  const [auto, setAuto] = useState(policy.autoEnabled);
  const [cands, setCands] = useState<DraftCandidate[]>(policy.candidates.map(fromDto));
  const [q, setQ] = useState('');
  const [results, setResults] = useState<BlockListItemDto[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<string | null>(null);

  useEffect(() => {
    setAuto(policy.autoEnabled);
    setCands(policy.candidates.map(fromDto));
  }, [policy]);

  useEffect(() => {
    if (!q.trim()) {
      setResults([]);
      return;
    }
    let alive = true;
    const t = window.setTimeout(() => {
      api<{ blocks: BlockListItemDto[] }>('GET', `/blocks?q=${encodeURIComponent(q.trim())}`)
        .then((r) => {
          if (!alive) return;
          setResults(
            r.blocks.filter(
              (b) =>
                (b.kind === 'SINGLE_PROBLEM' || b.kind === 'INDEPENDENT_SET') &&
                b.publishedVersionId,
            ),
          );
        })
        .catch(() => alive && setResults([]));
    }, 250);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [q]);

  const dirty =
    auto !== policy.autoEnabled ||
    JSON.stringify(
      cands.map((c) => [c.blockVersionId, c.teacherVerifiedPriorLearning, c.rangeTag]),
    ) !==
      JSON.stringify(
        policy.candidates.map((c) => [
          c.blockVersionId,
          c.teacherVerifiedPriorLearning,
          c.rangeTag ?? '',
        ]),
      );

  const add = (b: BlockListItemDto) => {
    if (!b.publishedVersionId) return;
    if (cands.some((c) => c.blockVersionId === b.publishedVersionId)) return;
    setCands((cs) => [
      ...cs,
      {
        key: crypto.randomUUID(),
        blockVersionId: b.publishedVersionId!,
        title: b.title,
        kind: b.kind,
        unitCount: b.answerSummary.total,
        teacherVerifiedPriorLearning: false,
        rangeTag: '',
        eligibleUnits: null,
      },
    ]);
    setQ('');
  };
  const move = (i: number, d: -1 | 1) =>
    setCands((cs) => {
      const n = [...cs];
      const j = i + d;
      if (j < 0 || j >= n.length) return cs;
      [n[i], n[j]] = [n[j]!, n[i]!];
      return n;
    });
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const body: UpdateFallbackPolicyRequest = {
        expectedRevision: policy.revision,
        autoEnabled: auto,
        candidates: cands.map((c) => ({
          blockVersionId: c.blockVersionId,
          selectedUnitIds: null,
          teacherVerifiedPriorLearning: c.teacherVerifiedPriorLearning,
          rangeTag: c.rangeTag.trim() || null,
        })),
      };
      const p = await api<FallbackPolicyDto>('PUT', `/plans/${planId}/fallback`, body);
      onSaved(p);
      setSavedAt(new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' }));
    } catch (e) {
      setError(e instanceof Error ? e.message : '저장하지 못했습니다.');
    } finally {
      setBusy(false);
    }
  };

  const verifiedEligible = cands
    .filter((c) => c.teacherVerifiedPriorLearning)
    .reduce((s, c) => s + (c.eligibleUnits ?? 0), 0);

  return (
    <section className="panel fallback-panel" data-fallback-auto={auto}>
      <div className="row plan-head">
        <h2>
          대체학습 후보{' '}
          <span className="muted small">
            질문·확인을 기다리는 동안 풀 <strong>기학습 범위</strong>의 새 문제
          </span>
        </h2>
        <span className="muted small">
          {dirty ? '저장되지 않은 변경' : savedAt ? `서버 저장됨 ${savedAt}` : ''}
        </span>
      </div>
      <label className="row fallback-auto">
        <input
          type="checkbox"
          checked={auto}
          disabled={!editable}
          onChange={(e) => setAuto(e.target.checked)}
        />
        <span>
          질문·확인 요청으로 진행이 멈추면 <strong>자동으로</strong> 새 문제를 배정
          <span className="muted small">
            {' '}
            (강사가 지도 중이면 배정하지 않음 · 시간만으로는 옮기지 않음)
          </span>
        </span>
      </label>
      {policy.exhaustedAt && (
        <p className="warn-box small">
          후보가 소진되어 배정하지 못했습니다 (
          {new Date(policy.exhaustedAt).toLocaleTimeString('ko-KR', {
            hour: '2-digit',
            minute: '2-digit',
          })}
          ). 후보를 더 추가하세요.
        </p>
      )}
      {cands.length === 0 ? (
        <p className="muted small">
          아직 후보가 없습니다. 아래에서 게시된 문제 블록을 검색해 추가하세요. 이 학생이 이미 학습한
          범위인지 강사가 확인해야 배정에 쓰입니다.
        </p>
      ) : (
        <ol className="fallback-cands">
          {cands.map((c, i) => (
            <li
              key={c.key}
              className="fallback-cand"
              data-verified={c.teacherVerifiedPriorLearning}
            >
              <span className="num">{i + 1}</span>
              <div className="grow">
                <strong>{c.title}</strong>{' '}
                <span className="muted small">
                  {c.kind === 'INDEPENDENT_SET' ? '독립 문제' : '한 문제'} · {c.unitCount}단위
                  {c.eligibleUnits !== null && ` · 배정 가능 ${c.eligibleUnits}`}
                </span>
                <label className="row small verify">
                  <input
                    type="checkbox"
                    checked={c.teacherVerifiedPriorLearning}
                    disabled={!editable}
                    onChange={(e) =>
                      setCands((cs) =>
                        cs.map((x, k) =>
                          k === i ? { ...x, teacherVerifiedPriorLearning: e.target.checked } : x,
                        ),
                      )
                    }
                  />
                  <span>이 학생이 이미 학습한 범위임을 확인했습니다</span>
                </label>
                <input
                  className="range-tag"
                  value={c.rangeTag}
                  disabled={!editable}
                  placeholder="범위 메모 (예: 일차방정식 복습)"
                  onChange={(e) =>
                    setCands((cs) =>
                      cs.map((x, k) => (k === i ? { ...x, rangeTag: e.target.value } : x)),
                    )
                  }
                />
              </div>
              <div className="order">
                <button
                  aria-label={`${c.title} 위로`}
                  disabled={!editable || i === 0}
                  onClick={() => move(i, -1)}
                >
                  ↑
                </button>
                <button
                  aria-label={`${c.title} 아래로`}
                  disabled={!editable || i === cands.length - 1}
                  onClick={() => move(i, 1)}
                >
                  ↓
                </button>
                <button
                  className="small-link"
                  disabled={!editable}
                  onClick={() => setCands((cs) => cs.filter((_, k) => k !== i))}
                >
                  제거
                </button>
              </div>
            </li>
          ))}
        </ol>
      )}
      {editable && (
        <div className="fallback-search">
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="게시된 문제 블록 검색해 후보로 추가"
            aria-label="대체 후보 검색"
          />
          {results.length > 0 && (
            <ul className="fallback-results">
              {results.slice(0, 8).map((b) => (
                <li key={b.templateId}>
                  <span>
                    {b.title}{' '}
                    <span className="muted small">
                      {b.kind === 'INDEPENDENT_SET' ? '독립 문제' : '한 문제'}
                      {b.source ? ` · ${b.source.textbookTitle} p.${b.source.pageIndex + 1}` : ''}
                    </span>
                  </span>
                  <button className="small-cmd" onClick={() => add(b)}>
                    후보 추가
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {error && <p className="error">{error}</p>}
      <div className="row plan-actions">
        {editable && (
          <button className="primary" disabled={!dirty || busy} onClick={() => void save()}>
            {busy ? '저장 중…' : '대체학습 설정 저장'}
          </button>
        )}
        <span className="muted small">
          확인된 후보에서 배정 가능한 새 단위 {verifiedEligible}개
          {cands.some((c) => !c.teacherVerifiedPriorLearning) && ' · 미확인 후보는 배정하지 않음'}
        </span>
      </div>
    </section>
  );
}
