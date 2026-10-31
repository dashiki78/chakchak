import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router';
import type {
  SessionReportResponse,
  SessionSummaryDto,
  StudentReportDto,
} from '@chakchak/contracts';
import { api, ApiError } from '../api/client';

const UNIT_LABEL: Record<string, string> = {
  READY: '시작 전',
  SOLVING: '풀이 중',
  SELF_CHECK: '자가채점',
  REVISING: '수정 중',
  AWAITING_REVIEW: '확인 대기',
  COMPLETED: '완료',
};
const BLOCK_LABEL: Record<string, string> = {
  NOT_STARTED: '시작 전',
  ACTIVE: '진행 중',
  COMPLETED: '완료',
  DEFERRED: '이월',
};
const TR_LABEL: Record<string, string> = {
  PENDING: '-',
  PASSED: '통과',
  RETRY: '다시 풀기',
  DEFERRED: '이월',
};

function fmtMin(sec: number): string {
  return `${Math.floor(sec / 60)}:${Math.floor(sec % 60)
    .toString()
    .padStart(2, '0')}`;
}

interface Draft {
  completedRange: string;
  unresolvedNotes: string;
  rpmHomework: string;
  nextStart: string;
}

function draftOf(s: StudentReportDto): Draft {
  return {
    completedRange: s.summary?.completedRange ?? '',
    unresolvedNotes: s.summary?.unresolvedNotes ?? '',
    rpmHomework: s.summary?.rpmHomework ?? '',
    nextStart: s.summary?.nextStart ?? s.suggestedNextStart ?? '',
  };
}

/**
 * 수업 기록 (01 R07, 03 §9 /sessions/:id/report, REPORT-01): 학생별 완료 범위·오답·강사 판정·미해결 요청·지도·대체학습과
 * 종료 요약(완료 범위·미해결 메모·RPM 숙제·다음 시작점). 미해결 요청은 종료로 해결되지 않고 이월로 남는다.
 */
export function SessionReportPage() {
  const { sessionId = '' } = useParams();
  const [data, setData] = useState<SessionReportResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const d = await api<SessionReportResponse>('GET', `/sessions/${sessionId}/report`);
      setData(d);
      setDrafts(Object.fromEntries(d.students.map((s) => [s.studentId, draftOf(s)])));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : '불러오지 못했습니다.');
    }
  }, [sessionId]);
  useEffect(() => {
    void load();
  }, [load]);

  const save = async (s: StudentReportDto, finalize: boolean) => {
    const d = drafts[s.studentId];
    if (!d) return;
    setBusy(s.studentId);
    setNotice(null);
    try {
      const r = await api<{ summary: SessionSummaryDto }>(
        'PUT',
        `/sessions/${sessionId}/students/${s.studentId}/summary`,
        {
          expectedRevision: s.summary?.revision ?? 0,
          completedRange: d.completedRange.trim() || null,
          unresolvedNotes: d.unresolvedNotes.trim() || null,
          rpmHomework: d.rpmHomework.trim() || null,
          nextStart: d.nextStart.trim() || null,
          finalize,
        },
      );
      setData((cur) =>
        cur
          ? {
              ...cur,
              students: cur.students.map((x) =>
                x.studentId === s.studentId ? { ...x, summary: r.summary } : x,
              ),
            }
          : cur,
      );
      setNotice(
        `${s.displayName}: ${finalize ? '요약을 확정했습니다' : '요약을 저장했습니다'} (서버 저장 ${new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })})`,
      );
    } catch (e) {
      setNotice(e instanceof ApiError || e instanceof Error ? e.message : '저장하지 못했습니다.');
      if (e instanceof ApiError && e.code === 'REVISION_CONFLICT') await load();
    } finally {
      setBusy(null);
    }
  };

  if (error && !data)
    return (
      <>
        <div className="topbar">
          <h1>수업 기록</h1>
          <Link className="btn" to="/teacher/sessions">
            수업 목록
          </Link>
        </div>
        <p className="error">{error}</p>
      </>
    );
  if (!data) return <p className="muted">불러오는 중…</p>;
  const s = data.session;

  return (
    <div className="report">
      <div className="topbar">
        <div>
          <h1>
            수업 기록 · {s.localDate} {s.className}
          </h1>
          <span className="muted small">
            {s.teacherName} ·{' '}
            {new Date(s.startsAt).toLocaleTimeString('ko-KR', {
              hour: '2-digit',
              minute: '2-digit',
            })}{' '}
            · {s.durationMinutes}분 ·{' '}
            <span className={`badge ${s.status === 'ENDED' ? '' : 'ok'}`}>
              {s.status === 'ENDED' ? '종료' : s.status === 'LIVE' ? '진행 중' : '예정'}
            </span>
          </span>
        </div>
        <div className="row">
          <Link className="btn" to={`/teacher/sessions/${sessionId}`}>
            계획
          </Link>
          <Link className="btn" to={`/teacher/sessions/${sessionId}/live`}>
            라이브
          </Link>
          <Link className="btn" to="/teacher/sessions">
            수업 목록
          </Link>
        </div>
      </div>
      {notice && <p className="status">{notice}</p>}
      {data.support.length > 0 && (
        <section className="panel">
          <h2>원장 지원 요청 이력</h2>
          <ul className="support-list">
            {data.support.map((r) => (
              <li key={r.id}>
                {new Date(r.createdAt).toLocaleTimeString('ko-KR', {
                  hour: '2-digit',
                  minute: '2-digit',
                })}{' '}
                {r.createdByName} → {r.studentName ?? '수업 전체'}
                {r.note && ` · ${r.note}`}
                {r.acknowledgedAt ? (
                  <span className="small">
                    {' '}
                    → {r.acknowledgedByName} 확인
                    {r.response && `: ${r.response}`}
                  </span>
                ) : (
                  <span className="badge warn"> 미확인</span>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {data.students.map((st) => {
        const d = drafts[st.studentId] ?? draftOf(st);
        const expanded = open === st.studentId;
        return (
          <section key={st.studentId} className="panel report-student" data-student={st.studentId}>
            <div className="row plan-head">
              <h2>
                {st.displayName}{' '}
                <span className="muted small">
                  블록 {st.totals.blocksCompleted}/{st.totals.blocks} 완료
                  {st.totals.blocksDeferred > 0 && ` · 이월 ${st.totals.blocksDeferred}`} · 단위{' '}
                  {st.totals.unitsCompleted}/{st.totals.units} · 오답 {st.totals.wrongCount} · 통과{' '}
                  {st.totals.passed} · 다시 {st.totals.retry} · 이월 판정 {st.totals.deferred}
                </span>
              </h2>
              <span className="row">
                {st.summary?.finalizedAt ? (
                  <span className="badge ok">
                    확정 ·{' '}
                    {new Date(st.summary.finalizedAt).toLocaleTimeString('ko-KR', {
                      hour: '2-digit',
                      minute: '2-digit',
                    })}{' '}
                    {st.summary.finalizedByName}
                  </span>
                ) : st.summary ? (
                  <span className="badge draft">요약 저장됨</span>
                ) : (
                  <span className="badge">요약 없음</span>
                )}
                <button
                  className="small-cmd"
                  onClick={() => setOpen(expanded ? null : st.studentId)}
                >
                  {expanded ? '접기' : '상세'}
                </button>
              </span>
            </div>
            {(st.requiredGoal || st.optionalGoal) && (
              <p className="muted small">
                {st.requiredGoal && `필수 목표: ${st.requiredGoal}`}
                {st.requiredGoal && st.optionalGoal && ' · '}
                {st.optionalGoal && `여유 목표: ${st.optionalGoal}`}
              </p>
            )}
            <div className="report-stats muted small">
              지도 {st.interventions.count}회 · {fmtMin(st.interventions.seconds)} · 대체학습 완료{' '}
              {st.fallback.completed}
              {st.fallback.paused > 0 && ` · 중단 ${st.fallback.paused}`} ·{' '}
              {fmtMin(st.fallback.seconds)}
              {st.unresolvedHelp.length > 0 && (
                <span className="warn-text">
                  {' '}
                  · 미해결 요청 {st.unresolvedHelp.length}건 (이월)
                </span>
              )}
            </div>
            {expanded && (
              <>
                <table className="report-table">
                  <thead>
                    <tr>
                      <th>블록</th>
                      <th>단위</th>
                      <th>상태</th>
                      <th>시도</th>
                      <th>자가채점</th>
                      <th>오답</th>
                      <th>강사 판정</th>
                    </tr>
                  </thead>
                  <tbody>
                    {st.blocks.map((b) =>
                      b.units.length === 0 ? (
                        <tr key={b.blockExecutionId}>
                          <td>
                            {b.isFallback && <span className="badge draft">대체</span>} {b.title}
                          </td>
                          <td colSpan={5} className="muted small">
                            {b.kind === 'CONCEPT'
                              ? '개념 설명'
                              : b.kind === 'VIDEO'
                                ? '동영상'
                                : '-'}
                          </td>
                          <td>{BLOCK_LABEL[b.status]}</td>
                        </tr>
                      ) : (
                        b.units.map((u, i) => (
                          <tr key={u.unitExecutionId}>
                            <td>
                              {i === 0 && (
                                <>
                                  {b.isFallback && <span className="badge draft">대체</span>}{' '}
                                  {b.title}{' '}
                                  <span className="muted small">{BLOCK_LABEL[b.status]}</span>
                                </>
                              )}
                            </td>
                            <td>{u.label}</td>
                            <td>{UNIT_LABEL[u.status] ?? u.status}</td>
                            <td>{u.attempts}</td>
                            <td>
                              {u.selfResult === 'CORRECT'
                                ? '맞음'
                                : u.selfResult === 'INCORRECT'
                                  ? '틀림'
                                  : '-'}
                            </td>
                            <td>{u.wrongCount}</td>
                            <td>{TR_LABEL[u.teacherResult]}</td>
                          </tr>
                        ))
                      ),
                    )}
                  </tbody>
                </table>
                {st.unresolvedHelp.length > 0 && (
                  <ul className="muted small">
                    {st.unresolvedHelp.map((h) => (
                      <li key={h.id}>
                        {h.kind === 'REVIEW' ? '확인' : '질문'} · {h.label} ·{' '}
                        {new Date(h.requestedAt).toLocaleTimeString('ko-KR', {
                          hour: '2-digit',
                          minute: '2-digit',
                        })}{' '}
                        요청 · {h.status === 'IN_SERVICE' ? '지도 중' : '미해결'}
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
            <div className="summary-form">
              <label className="field">
                <span>완료 범위</span>
                <input
                  value={d.completedRange}
                  onChange={(e) =>
                    setDrafts((ds) => ({
                      ...ds,
                      [st.studentId]: { ...d, completedRange: e.target.value },
                    }))
                  }
                  placeholder="예: 확인문제 1~3, 심화 1 중 2번까지"
                />
              </label>
              <label className="field">
                <span>미해결·메모</span>
                <input
                  value={d.unresolvedNotes}
                  onChange={(e) =>
                    setDrafts((ds) => ({
                      ...ds,
                      [st.studentId]: { ...d, unresolvedNotes: e.target.value },
                    }))
                  }
                  placeholder="예: 3번 질문 이월, 이항 실수 반복"
                />
              </label>
              <label className="field">
                <span>RPM 숙제</span>
                <input
                  value={d.rpmHomework}
                  onChange={(e) =>
                    setDrafts((ds) => ({
                      ...ds,
                      [st.studentId]: { ...d, rpmHomework: e.target.value },
                    }))
                  }
                  placeholder="예: RPM 3-2 홀수"
                />
              </label>
              <label className="field">
                <span>
                  다음 시작점{' '}
                  {st.suggestedNextStart && (
                    <span className="muted small">(제안: {st.suggestedNextStart})</span>
                  )}
                </span>
                <input
                  value={d.nextStart}
                  onChange={(e) =>
                    setDrafts((ds) => ({
                      ...ds,
                      [st.studentId]: { ...d, nextStart: e.target.value },
                    }))
                  }
                  placeholder="다음 수업에서 시작할 블록·단위"
                />
              </label>
              <div className="row">
                <button disabled={busy !== null} onClick={() => void save(st, false)}>
                  {busy === st.studentId ? '저장 중…' : '요약 저장'}
                </button>
                <button
                  className="primary"
                  disabled={busy !== null}
                  onClick={() => void save(st, true)}
                >
                  저장하고 확정
                </button>
              </div>
            </div>
          </section>
        );
      })}
    </div>
  );
}
