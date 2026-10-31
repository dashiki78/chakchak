import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router';
import type {
  BlockCommandResponse,
  FallbackAssignmentDto,
  HelpRequestDto,
  InterventionDto,
  LiveSessionResponse,
  LiveStudentDto,
  UnitCommandResponse,
} from '@chakchak/contracts';
import { api, ApiError } from '../api/client';
import { assetUrl } from '../api/assets';
import { InkCanvas } from '../ink/InkCanvas';
import { TeacherInk } from '../ink/TeacherInk';
import { useInkDocument } from '../ink/useInkDocument';
import { realtime, useRealtimeChannel, useRealtimeState } from '../realtime/client';

const UNIT_LABEL: Record<string, string> = {
  READY: '시작 전',
  SOLVING: '풀이 중',
  SELF_CHECK: '자가채점',
  REVISING: '수정 중',
  AWAITING_REVIEW: '확인 대기',
  COMPLETED: '완료',
};
const KIND_LABEL: Record<string, string> = {
  CONCEPT: '개념 설명',
  VIDEO: '동영상',
  SINGLE_PROBLEM: '한 문제',
  INDEPENDENT_SET: '독립 문제',
};
const BLOCK_LABEL: Record<string, string> = {
  NOT_STARTED: '시작 전',
  ACTIVE: '진행 중',
  COMPLETED: '완료',
  DEFERRED: '이월',
};

/**
 * 강사 라이브 (03 §8): 학생 카드(이름·기기 연결·현재 활동·작성 중 필기)와 오른쪽 대기열.
 * 수업 채널의 activity/presence 이벤트로 다시 읽고, 필기는 각 카드가 ink 채널로 직접 받는다.
 * 선택 학생의 확대 화면에서 교사 레이어로 첨삭한다(M4-3). 선택은 서버에 알려 같은 강사의 태블릿이 따라올 수 있다.
 */
export function SessionLivePage() {
  const { sessionId = '' } = useParams();
  const [data, setData] = useState<LiveSessionResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const rtState = useRealtimeState();
  const timer = useRef<number | null>(null);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);

  const load = useCallback(async () => {
    try {
      const d = await api<LiveSessionResponse>('GET', `/sessions/${sessionId}/live`);
      setData(d);
      setError(null);
      setUpdatedAt(new Date().toLocaleTimeString('ko-KR'));
    } catch (e) {
      setError(e instanceof Error ? e.message : '불러오지 못했습니다.');
    }
  }, [sessionId]);
  useEffect(() => {
    realtime.connect();
    void load();
    // 실시간이 끊겨 있어도 20초마다는 맞춘다
    const t = window.setInterval(() => void load(), 20_000);
    return () => window.clearInterval(t);
  }, [load]);

  // 이벤트가 몰릴 때 300ms로 묶어 한 번만 읽는다
  const scheduleLoad = useCallback(() => {
    if (timer.current !== null) return;
    timer.current = window.setTimeout(() => {
      timer.current = null;
      void load();
    }, 300);
  }, [load]);
  useRealtimeChannel(sessionId ? `session:${sessionId}` : null, (e) => {
    if (e.type === 'activity.changed' && e.reason === 'stroke') return; // 획은 카드가 직접 받는다
    if (e.type === 'activity.changed' || e.type === 'presence.changed' || e.type === 'help.changed')
      scheduleLoad();
  });
  useEffect(() => {
    if (rtState === 'OPEN') void load();
  }, [rtState, load]);
  // PC 선택 공유 (03 §8): 태블릿 첨삭 화면에 ‘PC에서 선택’으로 안내만 한다
  const pick = useCallback(
    (id: string | null) => {
      setSelected(id);
      void api('PUT', `/sessions/${sessionId}/focus`, { studentId: id }).catch(() => undefined);
    },
    [sessionId],
  );

  async function run(label: string, fn: () => Promise<void>) {
    setBusy(label);
    setNotice(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setNotice(e instanceof ApiError || e instanceof Error ? e.message : '실패했습니다.');
      if (e instanceof ApiError && e.code === 'REVISION_CONFLICT') await load();
    } finally {
      setBusy(null);
    }
  }
  const review = (s: LiveStudentDto, result: 'PASSED' | 'RETRY' | 'DEFERRED') =>
    run(`review:${s.studentId}`, async () => {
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
  const helpCmd = (r: HelpRequestDto, cmd: 'ack' | 'promise' | 'resolve') =>
    run(`help:${r.id}`, async () => {
      if (cmd === 'resolve')
        await api(
          'POST',
          `/help-requests/${r.id}/resolve`,
          {},
          { idempotencyKey: crypto.randomUUID() },
        );
      else
        await api(
          'POST',
          `/help-requests/${r.id}/acknowledge`,
          cmd === 'promise' ? { promiseInMinutes: 5 } : {},
          { idempotencyKey: crypto.randomUUID() },
        );
    });
  const startIntervention = (s: LiveStudentDto, helpRequestId?: string) =>
    run(`serve:${s.studentId}`, async () => {
      await api<InterventionDto>(
        'POST',
        '/interventions/start',
        { studentId: s.studentId, ...(helpRequestId ? { helpRequestId } : {}) },
        { idempotencyKey: crypto.randomUUID() },
      );
    });
  const endIntervention = (i: InterventionDto, result: 'RESOLVED' | 'CONTINUE' | 'DEFERRED') =>
    run(`end:${i.id}`, async () => {
      await api<InterventionDto>(
        'POST',
        `/interventions/${i.id}/end`,
        { result },
        { idempotencyKey: crypto.randomUUID() },
      );
    });
  const fallbackCmd = (
    s: LiveStudentDto,
    cmd:
      | { mode: 'NEW' }
      | { mode: 'RESUME'; assignmentId: string }
      | { mode: 'RETURN' | 'CANCEL'; assignmentId: string },
  ) =>
    run(`fallback:${s.studentId}`, async () => {
      if (cmd.mode === 'NEW' || cmd.mode === 'RESUME') {
        await api<FallbackAssignmentDto>(
          'POST',
          '/fallback-assignments',
          cmd.mode === 'NEW'
            ? { mode: 'NEW', studentId: s.studentId }
            : { mode: 'RESUME', studentId: s.studentId, assignmentId: cmd.assignmentId },
          { idempotencyKey: crypto.randomUUID() },
        );
      } else {
        await api(
          'POST',
          `/fallback-assignments/${cmd.assignmentId}/${cmd.mode === 'RETURN' ? 'return' : 'cancel'}`,
          {},
          { idempotencyKey: crypto.randomUUID() },
        );
      }
    });
  const blockCmd = (s: LiveStudentDto, cmd: 'start' | 'complete' | 'defer') =>
    run(`${cmd}:${s.studentId}`, async () => {
      const a = s.activity;
      if (!a) return;
      if (
        cmd === 'defer' &&
        !window.confirm(`${s.displayName}의 ‘${a.blockTitle}’을(를) 다음 시간으로 이월할까요?`)
      )
        return;
      await api<BlockCommandResponse>(
        'POST',
        `/block-executions/${a.blockExecutionId}/${cmd}`,
        { expectedRevision: a.revision },
        { idempotencyKey: crypto.randomUUID() },
      );
    });

  if (error && !data)
    return (
      <>
        <div className="topbar">
          <h1>강사 라이브</h1>
          <Link className="btn" to="/teacher/sessions">
            수업 목록
          </Link>
        </div>
        <p className="error">{error}</p>
      </>
    );
  if (!data) return <p className="muted">불러오는 중…</p>;

  const queue = {
    review: data.students.filter((s) => s.awaitingReview),
    idle: data.students.filter(
      (s) =>
        s.planStatus === 'PUBLISHED' &&
        !s.activity &&
        s.outline.some((o) => o.status !== 'COMPLETED' && o.status !== 'DEFERRED'),
    ),
    done: data.students.filter(
      (s) =>
        s.planStatus === 'PUBLISHED' &&
        !s.activity &&
        s.outline.length > 0 &&
        s.outline.every((o) => o.status === 'COMPLETED' || o.status === 'DEFERRED'),
    ),
    noPlan: data.students.filter((s) => s.planStatus !== 'PUBLISHED'),
    offline: data.students.filter((s) => s.device && !s.device.online),
    unassigned: data.students.filter((s) => !s.device),
    fallbackExhausted: data.students.filter(
      (s) => s.fallback.exhaustedAt && !s.fallback.active && s.fallback.eligibleUnits === 0,
    ),
    returnPending: data.students.filter((s) => s.fallback.active?.returnPending),
    fallbackLong: data.students.filter(
      (s) => s.fallback.active && s.fallback.active.elapsedSeconds >= 15 * 60,
    ),
  };
  const sel = data.students.find((s) => s.studentId === selected) ?? null;

  return (
    <>
      <div className="topbar">
        <div>
          <h1>
            강사 라이브 · {data.session.localDate} {data.session.className}
          </h1>
          <span className="muted small">
            <span className={`badge ${rtState === 'OPEN' ? 'ok' : 'warn'}`} data-rt={rtState}>
              {rtState === 'OPEN'
                ? '실시간 연결됨'
                : rtState === 'CONNECTING'
                  ? '실시간 연결 중…'
                  : '실시간 끊김 · 20초마다 갱신'}
            </span>{' '}
            {updatedAt && `마지막 갱신 ${updatedAt}`}
          </span>
        </div>
        <div className="row">
          <Link className="btn" to={`/teacher/sessions/${sessionId}/annotate`}>
            태블릿 첨삭
          </Link>
          <Link className="btn" to={`/teacher/sessions/${sessionId}`}>
            계획
          </Link>
          <Link className="btn" to="/teacher/sessions">
            수업 목록
          </Link>
        </div>
      </div>
      {notice && <p className="error">{notice}</p>}
      {data.support.some((r) => !r.acknowledgedAt) && (
        <div className="support-bar" data-support="OPEN">
          {data.support
            .filter((r) => !r.acknowledgedAt)
            .map((r) => (
              <div key={r.id} className="row">
                <strong>원장 지원 필요 · {r.studentName ?? '수업 전체'}</strong>
                {r.note && <span className="muted small">{r.note}</span>}
                <button
                  className="small-cmd primary"
                  disabled={busy !== null}
                  onClick={() =>
                    void run(`support:${r.id}`, async () => {
                      await api(
                        'POST',
                        `/support-requests/${r.id}/acknowledge`,
                        { response: '확인했습니다' },
                        { idempotencyKey: crypto.randomUUID() },
                      );
                    })
                  }
                >
                  확인 응답
                </button>
              </div>
            ))}
        </div>
      )}
      {data.myIntervention && (
        <div className="serving-bar" data-serving={data.myIntervention.studentId}>
          <strong>지도 중: {data.myIntervention.studentName}</strong>
          <span className="muted small">
            {' '}
            · {fmtSec((now - new Date(data.myIntervention.startedAt).getTime()) / 1000)}
          </span>
          <button
            className="small-cmd primary"
            disabled={busy !== null}
            onClick={() => void endIntervention(data.myIntervention!, 'RESOLVED')}
          >
            지도 끝 · 해결
          </button>
          <button
            className="small-cmd"
            disabled={busy !== null}
            onClick={() => void endIntervention(data.myIntervention!, 'CONTINUE')}
          >
            지도 끝 · 계속 기다림
          </button>
        </div>
      )}

      <div className="live-grid">
        <div className="live-main">
          {sel && (
            <section className="panel live-focus">
              <div className="row plan-head">
                <h2>
                  {sel.displayName} · {sel.activity ? sel.activity.blockTitle : '활동 없음'}
                  {sel.activity?.unit && ` · ${sel.activity.unit.label}`}
                </h2>
                <button onClick={() => pick(null)}>닫기</button>
              </div>
              {sel.activity?.unit ? (
                <TeacherInk
                  key={sel.activity.unit.attempt.inkDocumentId}
                  documentId={sel.activity.unit.attempt.inkDocumentId}
                  backgroundAssetId={sel.activity.unit.backgroundAssetId}
                  logicalWidth={sel.activity.unit.logicalWidth}
                  logicalHeight={sel.activity.unit.logicalHeight}
                  maxWidth={900}
                />
              ) : (
                <p className="muted">문제 풀이 중이 아닙니다.</p>
              )}
              <StudentActions
                s={sel}
                busy={busy}
                review={review}
                blockCmd={blockCmd}
                serve={(x) => void startIntervention(x)}
                endServe={(i, r) => void endIntervention(i, r)}
                fallbackCmd={fallbackCmd}
              />
            </section>
          )}
          <div className="live-cards">
            {data.students.map((s) => (
              <StudentCard
                key={s.studentId}
                s={s}
                selected={s.studentId === selected}
                onSelect={() => pick(s.studentId === selected ? null : s.studentId)}
                busy={busy}
                review={review}
                blockCmd={blockCmd}
                serve={(x) => void startIntervention(x)}
                endServe={(i, r) => void endIntervention(i, r)}
                fallbackCmd={fallbackCmd}
              />
            ))}
            {data.students.length === 0 && (
              <p className="muted">이 수업에 학생이 없습니다. 계획 화면에서 학생을 추가하세요.</p>
            )}
          </div>
        </div>
        <aside className="panel live-queue">
          <h2>대기열</h2>
          {data.queue.length > 0 && (
            <div className="queue-group help-queue" data-count={data.queue.length}>
              <h3>
                질문·확인 요청 <span className="badge warn">{data.queue.length}</span>
              </h3>
              <ul>
                {data.queue.map((r) => {
                  const waited = (now - new Date(r.requestedAt).getTime()) / 1000;
                  const overdue =
                    r.promisedAt && !r.serviceStartedAt && new Date(r.promisedAt).getTime() < now;
                  const st = data.students.find((x) => x.studentId === r.studentId);
                  return (
                    <li
                      key={r.id}
                      className={`help-item ${r.status === 'IN_SERVICE' ? 'serving' : ''} ${overdue ? 'overdue' : ''}`}
                      data-request={r.id}
                    >
                      <div>
                        <button className="small-link" onClick={() => pick(r.studentId)}>
                          {r.studentName}
                        </button>{' '}
                        <span className={`badge ${r.kind === 'REVIEW' ? '' : 'warn'}`}>
                          {r.kind === 'REVIEW' ? '확인' : '질문'}
                        </span>{' '}
                        <span className="muted small">{r.label}</span>
                      </div>
                      <div className="muted small">
                        {r.status === 'IN_SERVICE'
                          ? `지도 중 (${r.servingTeacherName ?? ''})`
                          : `${fmtSec(waited)} 대기${r.status === 'ACKNOWLEDGED' ? ' · 읽음' : ''}`}
                        {r.promisedAt && !r.serviceStartedAt && (
                          <span className={overdue ? 'error' : ''}>
                            {' '}
                            · 약속{' '}
                            {new Date(r.promisedAt).toLocaleTimeString('ko-KR', {
                              hour: '2-digit',
                              minute: '2-digit',
                            })}
                            {overdue && ' 초과'}
                          </span>
                        )}
                      </div>
                      <div className="row help-actions">
                        {r.status === 'OPEN' && (
                          <button
                            className="small-cmd"
                            disabled={busy !== null}
                            onClick={() => void helpCmd(r, 'ack')}
                          >
                            읽음
                          </button>
                        )}
                        {r.status !== 'IN_SERVICE' && (
                          <button
                            className="small-cmd"
                            disabled={busy !== null}
                            onClick={() => void helpCmd(r, 'promise')}
                          >
                            5분 뒤 약속
                          </button>
                        )}
                        {r.status !== 'IN_SERVICE' && st && (
                          <button
                            className="small-cmd primary"
                            disabled={busy !== null}
                            onClick={() => void startIntervention(st, r.id)}
                          >
                            지도 시작
                          </button>
                        )}
                        <button
                          className="small-cmd"
                          disabled={busy !== null}
                          onClick={() => void helpCmd(r, 'resolve')}
                        >
                          해결
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          <QueueGroup
            title="복귀 전달 대기"
            items={queue.returnPending}
            onPick={pick}
            badge="warn"
            note="복귀 명령을 보냈지만 학생 기기가 아직 적용하지 않았습니다 (연결 확인)"
          />
          <QueueGroup
            title="대체 자료 소진"
            items={queue.fallbackExhausted}
            onPick={pick}
            badge="warn"
            note="배정할 새 문제가 없습니다. 계획 화면에서 후보를 추가하거나 직접 지도하세요"
          />
          <QueueGroup
            title="대체학습 15분 이상"
            items={queue.fallbackLong}
            onPick={pick}
            badge="warn"
          />
          <QueueGroup title="확인 요청" items={queue.review} onPick={pick} badge="warn" />
          <QueueGroup title="수행 과제 없음" items={queue.idle} onPick={pick} badge="warn" />
          <QueueGroup title="연결 끊김" items={queue.offline} onPick={pick} badge="" />
          <QueueGroup title="태블릿 미배정" items={queue.unassigned} onPick={pick} badge="" />
          <QueueGroup title="계획 미게시" items={queue.noPlan} onPick={pick} badge="" />
          <QueueGroup title="오늘 활동 완료" items={queue.done} onPick={pick} badge="ok" />
          <p className="muted small">
            ‘읽음’과 ‘지도 시작’은 다른 기록입니다. 대기 시간은 실제 지도 시작까지 잽니다.
          </p>
        </aside>
      </div>
    </>
  );
}

function QueueGroup({
  title,
  items,
  onPick,
  badge,
  note,
}: {
  title: string;
  items: LiveStudentDto[];
  onPick: (id: string) => void;
  badge: string;
  note?: string;
}) {
  if (items.length === 0) return null;
  return (
    <div className="queue-group" data-queue={title}>
      <h3>
        {title} <span className={`badge ${badge}`}>{items.length}</span>
      </h3>
      {note && <p className="muted small">{note}</p>}
      <ul>
        {items.map((s) => (
          <li key={s.studentId}>
            <button className="small-link" onClick={() => onPick(s.studentId)}>
              {s.displayName}
            </button>
            {s.activity && (
              <span className="muted small">
                {' '}
                · {s.activity.blockTitle}
                {s.activity.unit && ` · ${s.activity.unit.label}`}
              </span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

type FallbackCmd = (
  s: LiveStudentDto,
  cmd:
    | { mode: 'NEW' }
    | { mode: 'RESUME'; assignmentId: string }
    | { mode: 'RETURN' | 'CANCEL'; assignmentId: string },
) => void;

function StudentCard({
  s,
  selected,
  onSelect,
  busy,
  review,
  blockCmd,
  serve,
  endServe,
  fallbackCmd,
}: {
  s: LiveStudentDto;
  selected: boolean;
  onSelect: () => void;
  busy: string | null;
  review: (s: LiveStudentDto, r: 'PASSED' | 'RETRY' | 'DEFERRED') => void;
  blockCmd: (s: LiveStudentDto, c: 'start' | 'complete' | 'defer') => void;
  serve: (s: LiveStudentDto) => void;
  endServe: (i: InterventionDto, r: 'RESOLVED' | 'CONTINUE' | 'DEFERRED') => void;
  fallbackCmd: FallbackCmd;
}) {
  const a = s.activity;
  const u = a?.unit ?? null;
  const total = s.outline.length;
  const done = s.outline.filter((o) => o.status === 'COMPLETED').length;
  return (
    <section className={`panel live-card ${selected ? 'selected' : ''}`} data-student={s.studentId}>
      <div className="row plan-head">
        <strong className="name" onClick={onSelect} role="button" tabIndex={0}>
          {s.displayName}
        </strong>
        <span className="row">
          {s.device ? (
            <span className={`badge ${s.device.online ? 'ok' : 'warn'}`}>
              {s.device.deviceName} · {s.device.online ? '온라인' : '끊김'}
            </span>
          ) : (
            <span className="badge">태블릿 없음</span>
          )}
          {s.awaitingReview && <span className="badge warn">확인 요청</span>}
          {s.helpRequests.some((r) => r.kind === 'HELP') && (
            <span className="badge warn">✋ 질문</span>
          )}
          {s.intervention && <span className="badge draft">지도 중</span>}
          {s.fallback.active && (
            <span
              className={`badge ${s.fallback.active.returnPending ? 'warn' : 'draft'}`}
              data-fallback={s.fallback.active.status}
            >
              {s.fallback.active.returnPending
                ? '복귀 전달 대기'
                : s.fallback.active.kind === 'RESUME'
                  ? '대체 이어 풀기'
                  : '대체학습'}{' '}
              {fmtSec(s.fallback.active.elapsedSeconds)}
            </span>
          )}
        </span>
      </div>
      <div className="muted small live-status">
        {a ? (
          <>
            {KIND_LABEL[a.blockKind]} · {a.blockTitle}
            {u && ` · ${u.label}`}
            {a.unitPosition &&
              a.unitPosition.total > 1 &&
              ` (${a.unitPosition.index + 1}/${a.unitPosition.total})`}{' '}
            · <strong>{u ? UNIT_LABEL[u.status] : BLOCK_LABEL[a.status]}</strong>
            {u && u.attempt.attemptNo > 1 && ` · ${u.attempt.attemptNo}번째 시도`} ·{' '}
            {a.position.index + 1}/{a.position.total}
          </>
        ) : s.planStatus !== 'PUBLISHED' ? (
          '계획 미게시'
        ) : total > 0 && done === total ? (
          '오늘 활동 모두 완료'
        ) : (
          '수행 과제 없음'
        )}
      </div>
      <div className="live-thumb" onClick={onSelect}>
        {u ? (
          <LiveInk
            key={u.attempt.inkDocumentId}
            documentId={u.attempt.inkDocumentId}
            backgroundAssetId={u.backgroundAssetId}
            logicalWidth={u.logicalWidth}
            logicalHeight={u.logicalHeight}
            maxWidth={340}
          />
        ) : (
          <div className="live-empty muted small">
            {a?.blockKind === 'CONCEPT'
              ? a.status === 'ACTIVE'
                ? '설명 중'
                : '설명 대기'
              : a?.blockKind === 'VIDEO'
                ? '영상 시청'
                : '-'}
          </div>
        )}
      </div>
      <StudentActions
        s={s}
        busy={busy}
        review={review}
        blockCmd={blockCmd}
        serve={serve}
        endServe={endServe}
        fallbackCmd={fallbackCmd}
        compact
      />
      {(s.interventionCount > 0 || s.fallback.completedCount > 0) && (
        <span className="muted small">
          {s.interventionCount > 0 &&
            `오늘 지도 ${s.interventionCount}회 · ${fmtSec(s.interventionSeconds)}`}
          {s.interventionCount > 0 && s.fallback.completedCount > 0 && ' · '}
          {s.fallback.completedCount > 0 &&
            `대체 ${s.fallback.completedCount}문제 · ${fmtSec(s.fallback.totalSeconds)}`}
        </span>
      )}
    </section>
  );
}

function FallbackActions({
  s,
  busy,
  cls,
  fallbackCmd,
}: {
  s: LiveStudentDto;
  busy: string | null;
  cls: string;
  fallbackCmd: FallbackCmd;
}) {
  const fb = s.fallback;
  const waiting = s.helpRequests.length > 0 || s.awaitingReview;
  if (fb.active) {
    return (
      <>
        {!fb.active.returnPending && (
          <button
            className={`${cls} primary`}
            disabled={busy !== null}
            title="원래 문제로 돌아가게 합니다. 학생 기기가 필기를 저장한 뒤 적용합니다"
            onClick={() => fallbackCmd(s, { mode: 'RETURN', assignmentId: fb.active!.id })}
          >
            복귀 요청
          </button>
        )}
        {fb.active.status === 'RESERVED' && (
          <button
            className={cls}
            disabled={busy !== null}
            onClick={() => fallbackCmd(s, { mode: 'CANCEL', assignmentId: fb.active!.id })}
          >
            대체 취소
          </button>
        )}
      </>
    );
  }
  return (
    <>
      {waiting && fb.eligibleUnits > 0 && (
        <button
          className={cls}
          disabled={busy !== null}
          title={`배정 가능한 새 문제 ${fb.eligibleUnits}개`}
          onClick={() => fallbackCmd(s, { mode: 'NEW' })}
        >
          새 문제 배정
        </button>
      )}
      {fb.paused.length > 0 && (
        <button
          className={cls}
          disabled={busy !== null}
          title={`중단한 대체 문제: ${fb.paused[0]!.blockTitle} · ${fb.paused[0]!.unitLabel}`}
          onClick={() => fallbackCmd(s, { mode: 'RESUME', assignmentId: fb.paused[0]!.id })}
        >
          대체 이어 풀기
        </button>
      )}
      {waiting && fb.eligibleUnits === 0 && fb.exhaustedAt && (
        <span className="badge warn" data-fallback="EXHAUSTED">
          대체 자료 소진
        </span>
      )}
    </>
  );
}

function StudentActions({
  s,
  busy,
  review,
  blockCmd,
  serve,
  endServe,
  fallbackCmd,
  compact,
}: {
  s: LiveStudentDto;
  busy: string | null;
  review: (s: LiveStudentDto, r: 'PASSED' | 'RETRY' | 'DEFERRED') => void;
  blockCmd: (s: LiveStudentDto, c: 'start' | 'complete' | 'defer') => void;
  serve: (s: LiveStudentDto) => void;
  endServe: (i: InterventionDto, r: 'RESOLVED' | 'CONTINUE' | 'DEFERRED') => void;
  fallbackCmd: FallbackCmd;
  compact?: boolean;
}) {
  const a = s.activity;
  const cls = compact ? 'small-cmd' : '';
  const serving = s.intervention;
  if (!a)
    return (
      <div className="row live-actions">
        {serving ? (
          <button
            className={`${cls} primary`}
            disabled={busy !== null}
            onClick={() => endServe(serving, 'RESOLVED')}
          >
            지도 끝
          </button>
        ) : (
          <button className={cls} disabled={busy !== null} onClick={() => serve(s)}>
            지도 시작
          </button>
        )}
      </div>
    );
  const u = a.unit;
  return (
    <div className="row live-actions">
      {serving ? (
        <>
          <button
            className={`${cls} primary`}
            disabled={busy !== null}
            onClick={() => endServe(serving, 'RESOLVED')}
          >
            지도 끝 · 해결
          </button>
          <button
            className={cls}
            disabled={busy !== null}
            onClick={() => endServe(serving, 'CONTINUE')}
          >
            지도 끝 · 계속
          </button>
        </>
      ) : (
        <button className={cls} disabled={busy !== null} onClick={() => serve(s)}>
          지도 시작
        </button>
      )}
      {u && (u.status === 'AWAITING_REVIEW' || u.status === 'SELF_CHECK') && (
        <>
          <button
            className={`${cls} primary`}
            disabled={busy !== null}
            onClick={() => review(s, 'PASSED')}
          >
            통과
          </button>
          <button className={cls} disabled={busy !== null} onClick={() => review(s, 'RETRY')}>
            다시 풀기
          </button>
        </>
      )}
      {a.blockKind === 'CONCEPT' && a.status === 'NOT_STARTED' && (
        <button className={cls} disabled={busy !== null} onClick={() => blockCmd(s, 'start')}>
          설명 시작
        </button>
      )}
      {(a.blockKind === 'CONCEPT' || a.blockKind === 'VIDEO') && (
        <button
          className={`${cls} primary`}
          disabled={busy !== null}
          onClick={() => blockCmd(s, 'complete')}
        >
          {a.blockKind === 'CONCEPT' ? '설명 끝 · 다음으로' : '다 본 것으로 처리'}
        </button>
      )}
      <button
        className={cls}
        disabled={busy !== null}
        onClick={() => blockCmd(s, 'defer')}
        title="다음 시간으로 이월"
      >
        이월
      </button>
      <FallbackActions s={s} busy={busy} cls={cls} fallbackCmd={fallbackCmd} />
    </div>
  );
}

function fmtSec(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  return `${m}:${(s % 60).toString().padStart(2, '0')}`;
}

/** 학생 필기 실시간 보기 (읽기 전용). 문서의 모든 레이어를 보여 준다. */
function LiveInk({
  documentId,
  backgroundAssetId,
  logicalWidth,
  logicalHeight,
  maxWidth,
  large,
}: {
  documentId: string;
  backgroundAssetId: string | null;
  logicalWidth: number;
  logicalHeight: number;
  maxWidth: number;
  large?: boolean;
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
          maxWidth={maxWidth}
          maxHeight={large ? 'calc(100vh - 300px)' : '220px'}
        />
      )}
      <span className="muted small live-strokes">
        획 {ink.strokes.length}개 · seq {ink.latestSeq}
      </span>
    </div>
  );
}
