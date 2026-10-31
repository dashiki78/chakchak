import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import type {
  DirectorLiveResponse,
  DirectorSessionDto,
  DirectorStudentDto,
  SupportRequestDto,
} from '@chakchak/contracts';
import { api } from '../api/client';
import { assetUrl } from '../api/assets';
import { InkCanvas } from '../ink/InkCanvas';
import { useInkDocument } from '../ink/useInkDocument';
import { realtime, useRealtimeState } from '../realtime/client';

const UNIT_LABEL: Record<string, string> = {
  READY: '시작 전',
  SOLVING: '풀이 중',
  SELF_CHECK: '자가채점',
  REVISING: '수정 중',
  AWAITING_REVIEW: '확인 대기',
  COMPLETED: '완료',
};

function fmtMin(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}

/**
 * 원장 관제 (01 R07, 03 §9): 학원 전체 진행 수업 → 학생별 활동·대기·경보 → 읽기 전용 풀이.
 * 학생 활동을 바꾸는 버튼은 없다. ‘지원 필요’ 표시만 강사에게 보내고 강사의 확인 응답을 본다.
 * 연결 끊김은 회색 ‘불명’이며 무활동으로 세지 않는다. 강사 효율 순위를 만들지 않는다.
 */
export function DirectorLivePage() {
  const [data, setData] = useState<DirectorLiveResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [selected, setSelected] = useState<{ sessionId: string; studentId: string } | null>(null);
  const [supportNote, setSupportNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const rtState = useRealtimeState();
  const timer = useRef<number | null>(null);

  const load = useCallback(async () => {
    try {
      const d = await api<DirectorLiveResponse>('GET', '/director/live');
      setData(d);
      setError(null);
      setUpdatedAt(new Date().toLocaleTimeString('ko-KR'));
    } catch (e) {
      setError(e instanceof Error ? e.message : '불러오지 못했습니다.');
    }
  }, []);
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
    }, 500);
  }, [load]);
  useEffect(() => {
    if (rtState === 'OPEN') void load();
  }, [rtState, load]);

  const sessionKey = (data?.sessions.map((s) => s.id) ?? []).join(',');
  // 진행 수업 채널을 모두 구독해 활동·요청 변화를 받는다 (원장은 모든 수업 구독 가능)
  useEffect(() => {
    if (!sessionKey) return;
    const offs = sessionKey.split(',').map((id) =>
      realtime.subscribe(`session:${id}`, (e) => {
        if (e.type === 'activity.changed' && e.reason === 'stroke') return;
        if (
          e.type === 'activity.changed' ||
          e.type === 'help.changed' ||
          e.type === 'presence.changed'
        )
          scheduleLoad();
      }),
    );
    return () => offs.forEach((off) => off());
  }, [sessionKey, scheduleLoad]);

  const requestSupport = async (s: DirectorSessionDto, st: DirectorStudentDto | null) => {
    setBusy(true);
    setNotice(null);
    try {
      await api<SupportRequestDto>(
        'POST',
        '/support-requests',
        { sessionId: s.id, studentId: st?.studentId ?? null, note: supportNote.trim() || null },
        { idempotencyKey: crypto.randomUUID() },
      );
      setSupportNote('');
      setNotice('강사에게 지원 필요 표시를 보냈습니다. 강사가 확인하면 여기에 응답이 보입니다.');
      await load();
    } catch (e) {
      setNotice(e instanceof Error ? e.message : '보내지 못했습니다.');
    } finally {
      setBusy(false);
    }
  };

  if (error && !data)
    return (
      <>
        <div className="topbar">
          <h1>원장 관제</h1>
        </div>
        <p className="error">{error}</p>
      </>
    );
  if (!data) return <p className="muted">불러오는 중…</p>;

  const sel =
    selected &&
    data.sessions
      .find((s) => s.id === selected.sessionId)
      ?.students.find((st) => st.studentId === selected.studentId);
  const selSession = selected ? data.sessions.find((s) => s.id === selected.sessionId) : null;
  const totalAlerts = data.sessions.reduce((n, s) => n + s.alertCount, 0);

  return (
    <div className="director">
      <div className="topbar">
        <div>
          <h1>원장 관제</h1>
          <span className="muted small">
            <span className={`badge ${rtState === 'OPEN' ? 'ok' : 'warn'}`} data-rt={rtState}>
              {rtState === 'OPEN' ? '실시간 연결됨' : '실시간 끊김 · 20초마다 갱신'}
            </span>{' '}
            {updatedAt && `마지막 갱신 ${updatedAt}`} · 경보 {totalAlerts}건 · 기준: 질문{' '}
            {data.thresholds.helpWaitSec / 60}분, 대체 {data.thresholds.fallbackLongSec / 60}분·
            {data.thresholds.fallbackRepeat}회, 종료 {data.thresholds.endSoonSec / 60}분 전
          </span>
        </div>
        <Link className="btn" to="/teacher/sessions">
          수업 목록 · 기록
        </Link>
      </div>
      {notice && <p className="status">{notice}</p>}
      {data.sessions.length === 0 && (
        <section className="panel">
          <p className="muted">오늘 예정되거나 진행 중인 수업이 없습니다.</p>
        </section>
      )}
      <div className="director-grid">
        <div className="director-main">
          {data.sessions.map((s) => (
            <section key={s.id} className="panel director-session" data-session={s.id}>
              <div className="row plan-head">
                <h2>
                  {s.className} · {s.teacherName}{' '}
                  <span className={`badge ${s.status === 'LIVE' ? 'ok' : ''}`}>
                    {s.status === 'LIVE' ? '진행 중' : '예정'}
                  </span>
                </h2>
                <span className="muted small">
                  {new Date(s.startsAt).toLocaleTimeString('ko-KR', {
                    hour: '2-digit',
                    minute: '2-digit',
                  })}{' '}
                  시작 · {s.durationMinutes}분 ·{' '}
                  {s.minutesLeft >= 0
                    ? `종료까지 ${s.minutesLeft}분`
                    : `종료 예정 ${-s.minutesLeft}분 지남`}
                  {s.alertCount > 0 && <span className="badge warn"> 경보 {s.alertCount}</span>}
                  {' · '}
                  <Link to={`/teacher/sessions/${s.id}/report`}>기록</Link>
                </span>
              </div>
              {s.support.length > 0 && (
                <ul className="support-list">
                  {s.support.map((r) => (
                    <li key={r.id} data-support={r.acknowledgedAt ? 'ACK' : 'OPEN'}>
                      <span className={`badge ${r.acknowledgedAt ? 'ok' : 'warn'}`}>
                        {r.acknowledgedAt ? '강사 확인' : '지원 필요'}
                      </span>{' '}
                      {r.studentName ?? '수업 전체'}
                      {r.note && <span className="muted small"> · {r.note}</span>}
                      {r.acknowledgedAt && (
                        <span className="small">
                          {' '}
                          → {r.acknowledgedByName}: {r.response ?? '확인'}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              <table className="director-table">
                <thead>
                  <tr>
                    <th>학생</th>
                    <th>연결</th>
                    <th>현재 활동</th>
                    <th>진행</th>
                    <th>대기·지도</th>
                    <th>대체학습</th>
                    <th>경보</th>
                  </tr>
                </thead>
                <tbody>
                  {s.students.map((st) => (
                    <tr
                      key={st.studentId}
                      data-student={st.studentId}
                      className={`${st.alerts.length ? 'alert' : ''} ${
                        selected?.studentId === st.studentId ? 'selected' : ''
                      }`}
                      onClick={() => setSelected({ sessionId: s.id, studentId: st.studentId })}
                    >
                      <td>
                        <strong>{st.displayName}</strong>
                        {st.requiredGoal && (
                          <div className="muted small">목표: {st.requiredGoal}</div>
                        )}
                      </td>
                      <td>
                        <span
                          className={`badge ${
                            st.connection === 'ONLINE'
                              ? 'ok'
                              : st.connection === 'UNKNOWN'
                                ? 'gray'
                                : ''
                          }`}
                          data-connection={st.connection}
                        >
                          {st.connection === 'ONLINE'
                            ? '온라인'
                            : st.connection === 'UNKNOWN'
                              ? '불명'
                              : '태블릿 없음'}
                        </span>
                        {st.deviceName && <div className="muted small">{st.deviceName}</div>}
                      </td>
                      <td>
                        {st.activity ? (
                          <>
                            {st.activity.isFallback && <span className="badge draft">대체</span>}{' '}
                            {st.activity.blockTitle}
                            {st.activity.unitLabel && ` · ${st.activity.unitLabel}`}
                            {st.activity.unitStatus && (
                              <div className="muted small">
                                {UNIT_LABEL[st.activity.unitStatus] ?? st.activity.unitStatus}
                              </div>
                            )}
                          </>
                        ) : st.planStatus !== 'PUBLISHED' ? (
                          <span className="muted">계획 미게시</span>
                        ) : (
                          <span className="muted">활동 없음</span>
                        )}
                      </td>
                      <td>
                        {st.progress.completed}/{st.progress.total}
                        {st.progress.deferred > 0 && ` · 이월 ${st.progress.deferred}`}
                        {st.awaitingReviewCount > 0 && (
                          <div className="small warn-text">확인 남음 {st.awaitingReviewCount}</div>
                        )}
                      </td>
                      <td>
                        {st.intervention ? (
                          <span className="badge draft">
                            지도 중 · {st.intervention.teacherName}
                          </span>
                        ) : st.helpWaiting ? (
                          <>
                            <span className="badge warn">
                              {st.helpWaiting.kind === 'REVIEW' ? '확인' : '질문'}{' '}
                              {fmtMin(st.helpWaiting.waitingSeconds)}
                            </span>
                            {st.helpWaiting.promisedAt && (
                              <div className="muted small">
                                약속{' '}
                                {new Date(st.helpWaiting.promisedAt).toLocaleTimeString('ko-KR', {
                                  hour: '2-digit',
                                  minute: '2-digit',
                                })}
                              </div>
                            )}
                          </>
                        ) : (
                          <span className="muted small">-</span>
                        )}
                      </td>
                      <td>
                        {st.fallback ? (
                          <span className={`badge ${st.fallback.returnPending ? 'warn' : 'draft'}`}>
                            {st.fallback.returnPending
                              ? '복귀 대기'
                              : st.fallback.kind === 'RESUME'
                                ? '이어 풀기'
                                : '대체'}{' '}
                            {fmtMin(st.fallback.elapsedSeconds)}
                          </span>
                        ) : st.fallbackCompletedCount > 0 ? (
                          <span className="muted small">
                            {st.fallbackCompletedCount}회 · {fmtMin(st.fallbackTotalSeconds)}
                          </span>
                        ) : (
                          <span className="muted small">-</span>
                        )}
                      </td>
                      <td className="alerts">
                        {st.alerts.map((a) => (
                          <span key={a.code} className="badge warn" data-alert={a.code}>
                            {a.label}
                          </span>
                        ))}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          ))}
        </div>
        <aside className="panel director-side">
          {sel && selSession ? (
            <>
              <div className="row plan-head">
                <h2>
                  {sel.displayName} <span className="muted small">읽기 전용</span>
                </h2>
                <button onClick={() => setSelected(null)}>닫기</button>
              </div>
              <p className="muted small">
                {selSession.className} · {selSession.teacherName}
                {sel.lastActivityAt &&
                  ` · 마지막 활동 ${new Date(sel.lastActivityAt).toLocaleTimeString('ko-KR')}`}
              </p>
              {sel.activity?.attempt ? (
                <ReadOnlyInk
                  key={sel.activity.attempt.inkDocumentId}
                  documentId={sel.activity.attempt.inkDocumentId}
                  backgroundAssetId={sel.activity.attempt.backgroundAssetId}
                  logicalWidth={sel.activity.attempt.logicalWidth}
                  logicalHeight={sel.activity.attempt.logicalHeight}
                />
              ) : (
                <p className="muted">문제 풀이 중이 아닙니다.</p>
              )}
              <div className="support-form">
                <input
                  value={supportNote}
                  onChange={(e) => setSupportNote(e.target.value)}
                  placeholder="강사에게 전할 메모 (선택)"
                  aria-label="지원 메모"
                />
                <button
                  className="primary"
                  disabled={busy}
                  onClick={() => void requestSupport(selSession, sel)}
                >
                  지원 필요 표시
                </button>
              </div>
              <p className="muted small">
                학생 활동은 강사만 바꿉니다. 원장 화면은 보기와 지원 표시만 합니다.
              </p>
            </>
          ) : (
            <p className="muted">학생 행을 누르면 풀이를 읽기 전용으로 볼 수 있습니다.</p>
          )}
        </aside>
      </div>
    </div>
  );
}

function ReadOnlyInk({
  documentId,
  backgroundAssetId,
  logicalWidth,
  logicalHeight,
}: {
  documentId: string;
  backgroundAssetId: string | null;
  logicalWidth: number;
  logicalHeight: number;
}) {
  const ink = useInkDocument(documentId, null);
  const [bg, setBg] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    if (backgroundAssetId)
      assetUrl(backgroundAssetId)
        .then((u) => alive && setBg(u))
        .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [backgroundAssetId]);
  return (
    <div className="live-ink" data-strokes={ink.strokes.length}>
      {!ink.ready ? (
        <div className="asset-loading">불러오는 중…</div>
      ) : (
        <InkCanvas
          logicalWidth={logicalWidth}
          logicalHeight={logicalHeight}
          backgroundUrl={bg}
          strokes={[]}
          overlayStrokes={ink.strokes}
          tool="PAN"
          style={{ tool: 'PEN', color: '#172b35', width: 3 }}
          readOnly
          maxHeight="50vh"
        />
      )}
      <span className="muted small live-strokes">획 {ink.strokes.length}개</span>
    </div>
  );
}
