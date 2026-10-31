import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import type {
  InterventionDto,
  LiveSessionResponse,
  LiveStudentDto,
  UnitCommandResponse,
} from '@chakchak/contracts';
import { api, ApiError } from '../api/client';
import { useAuth } from '../auth/AuthProvider';
import { TeacherInk } from '../ink/TeacherInk';
import { realtime, useRealtimeChannel, useRealtimeState } from '../realtime/client';

const UNIT_LABEL: Record<string, string> = {
  READY: '시작 전',
  SOLVING: '풀이 중',
  SELF_CHECK: '자가채점',
  REVISING: '수정 중',
  AWAITING_REVIEW: '확인 대기',
  COMPLETED: '완료',
};

/**
 * 교사 태블릿 첨삭 (03 §8, M4-3). 학생을 골라 현재 풀이 위에 첨삭한다.
 * 강사 PC에서 선택한 학생은 ‘PC에서 선택’ 안내로만 알리고 화면을 강제로 바꾸지 않는다.
 * 지도 시작/끝·통과/다시 풀기도 여기서 할 수 있다.
 */
export function AnnotatePage() {
  const { sessionId = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const { principal } = useAuth();
  const myMembershipId = principal?.kind === 'MEMBER' ? principal.membershipId : null;
  const [data, setData] = useState<LiveSessionResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pcFocus, setPcFocus] = useState<string | null>(null);
  const rtState = useRealtimeState();
  const timer = useRef<number | null>(null);
  const selected = params.get('student');

  const load = useCallback(async () => {
    try {
      const d = await api<LiveSessionResponse>('GET', `/sessions/${sessionId}/live`);
      setData(d);
      setError(null);
      if (d.focus) setPcFocus(d.focus.studentId);
    } catch (e) {
      setError(e instanceof Error ? e.message : '불러오지 못했습니다.');
    }
  }, [sessionId]);
  useEffect(() => {
    realtime.connect();
    void load();
    const t = window.setInterval(() => void load(), 20_000);
    return () => window.clearInterval(t);
  }, [load]);
  const scheduleLoad = useCallback(() => {
    if (timer.current !== null) return;
    timer.current = window.setTimeout(() => {
      timer.current = null;
      void load();
    }, 300);
  }, [load]);
  useRealtimeChannel(sessionId ? `session:${sessionId}` : null, (e) => {
    if (e.type === 'session.focus_changed') {
      if (e.membershipId === myMembershipId) setPcFocus(e.studentId);
      return;
    }
    if (e.type === 'activity.changed' && e.reason === 'stroke') return;
    if (e.type === 'activity.changed' || e.type === 'presence.changed' || e.type === 'help.changed')
      scheduleLoad();
  });
  useEffect(() => {
    if (rtState === 'OPEN') void load();
  }, [rtState, load]);

  const select = (id: string | null) => {
    const next = new URLSearchParams(params);
    if (id) next.set('student', id);
    else next.delete('student');
    setParams(next, { replace: true });
  };

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setNotice(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setNotice(e instanceof ApiError || e instanceof Error ? e.message : '실패했습니다.');
      if (e instanceof ApiError && e.code === 'REVISION_CONFLICT') await load();
    } finally {
      setBusy(false);
    }
  }
  const review = (s: LiveStudentDto, result: 'PASSED' | 'RETRY') =>
    run(async () => {
      const u = s.activity?.unit;
      if (!u) return;
      const fresh = await api<{ unit: { revision: number } }>('GET', `/units/${u.executionId}`);
      await api<UnitCommandResponse>(
        'POST',
        `/units/${u.executionId}/review`,
        { expectedRevision: fresh.unit.revision, result },
        { idempotencyKey: crypto.randomUUID() },
      );
    });
  const serve = (s: LiveStudentDto) =>
    run(async () => {
      await api<InterventionDto>(
        'POST',
        '/interventions/start',
        { studentId: s.studentId },
        { idempotencyKey: crypto.randomUUID() },
      );
    });
  const endServe = (i: InterventionDto, result: 'RESOLVED' | 'CONTINUE') =>
    run(async () => {
      await api<InterventionDto>(
        'POST',
        `/interventions/${i.id}/end`,
        { result },
        { idempotencyKey: crypto.randomUUID() },
      );
    });

  if (error && !data)
    return (
      <>
        <div className="topbar">
          <h1>태블릿 첨삭</h1>
          <Link className="btn" to={`/teacher/sessions/${sessionId}/live`}>
            라이브
          </Link>
        </div>
        <p className="error">{error}</p>
      </>
    );
  if (!data) return <p className="muted">불러오는 중…</p>;

  const sel = data.students.find((s) => s.studentId === selected) ?? null;
  const focusStudent =
    pcFocus && pcFocus !== selected
      ? (data.students.find((s) => s.studentId === pcFocus) ?? null)
      : null;
  const u = sel?.activity?.unit ?? null;

  return (
    <div className="annotate">
      <div className="topbar">
        <div>
          <h1>
            태블릿 첨삭 · {data.session.localDate} {data.session.className}
          </h1>
          <span className="muted small">
            <span className={`badge ${rtState === 'OPEN' ? 'ok' : 'warn'}`} data-rt={rtState}>
              {rtState === 'OPEN'
                ? '실시간 연결됨'
                : rtState === 'CONNECTING'
                  ? '연결 중…'
                  : '끊김'}
            </span>
          </span>
        </div>
        <div className="row">
          <Link className="btn" to={`/teacher/sessions/${sessionId}/live`}>
            PC 라이브
          </Link>
        </div>
      </div>
      <div className="student-chips" role="tablist">
        {data.students.map((s) => (
          <button
            key={s.studentId}
            role="tab"
            aria-selected={s.studentId === selected}
            className={`chip ${s.studentId === selected ? 'active' : ''}`}
            data-student={s.studentId}
            onClick={() => select(s.studentId)}
          >
            {s.displayName}
            {s.helpRequests.some((r) => r.kind === 'HELP') && ' ✋'}
            {s.awaitingReview && ' ·확인'}
            {s.intervention && ' ·지도중'}
          </button>
        ))}
      </div>
      {focusStudent && (
        <div className="focus-bar" data-focus={focusStudent.studentId}>
          <span>
            PC에서 선택: <strong>{focusStudent.displayName}</strong>
            {focusStudent.activity && ` · ${focusStudent.activity.blockTitle}`}
          </span>
          <button className="small-cmd primary" onClick={() => select(focusStudent.studentId)}>
            열기
          </button>
          <button className="small-cmd" onClick={() => setPcFocus(null)}>
            무시
          </button>
        </div>
      )}
      {notice && <p className="error">{notice}</p>}
      {!sel && <p className="muted">위에서 학생을 선택하세요.</p>}
      {sel && (
        <section className="panel annotate-main" data-student={sel.studentId}>
          <div className="row plan-head">
            <h2>
              {sel.displayName}
              {sel.activity ? ` · ${sel.activity.blockTitle}` : ' · 활동 없음'}
              {u && ` · ${u.label} · ${UNIT_LABEL[u.status] ?? u.status}`}
            </h2>
            <div className="row live-actions">
              {sel.intervention ? (
                <>
                  <button
                    className="small-cmd primary"
                    disabled={busy}
                    onClick={() => void endServe(sel.intervention!, 'RESOLVED')}
                  >
                    지도 끝 · 해결
                  </button>
                  <button
                    className="small-cmd"
                    disabled={busy}
                    onClick={() => void endServe(sel.intervention!, 'CONTINUE')}
                  >
                    지도 끝 · 계속
                  </button>
                </>
              ) : (
                <button className="small-cmd" disabled={busy} onClick={() => void serve(sel)}>
                  지도 시작
                </button>
              )}
              {u && (u.status === 'AWAITING_REVIEW' || u.status === 'SELF_CHECK') && (
                <>
                  <button
                    className="small-cmd primary"
                    disabled={busy}
                    onClick={() => void review(sel, 'PASSED')}
                  >
                    통과
                  </button>
                  <button
                    className="small-cmd"
                    disabled={busy}
                    onClick={() => void review(sel, 'RETRY')}
                  >
                    다시 풀기
                  </button>
                </>
              )}
            </div>
          </div>
          {u ? (
            <TeacherInk
              key={u.attempt.inkDocumentId}
              documentId={u.attempt.inkDocumentId}
              backgroundAssetId={u.backgroundAssetId}
              logicalWidth={u.logicalWidth}
              logicalHeight={u.logicalHeight}
              maxHeight="calc(100vh - 260px)"
            />
          ) : (
            <p className="muted">
              {sel.activity
                ? '문제 풀이 중이 아닙니다 (개념 설명·동영상).'
                : '현재 활동이 없습니다.'}
            </p>
          )}
        </section>
      )}
    </div>
  );
}
