import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router';
import type {
  BlockCommandResponse,
  LiveSessionResponse,
  LiveStudentDto,
  UnitCommandResponse,
} from '@chakchak/contracts';
import { api, ApiError } from '../api/client';
import { assetUrl } from '../api/assets';
import { InkCanvas } from '../ink/InkCanvas';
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
 * 첨삭(교사 레이어)·질문 대기열은 M4-2·3.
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
    if (e.type === 'activity.changed' || e.type === 'presence.changed') scheduleLoad();
  });
  useEffect(() => {
    if (rtState === 'OPEN') void load();
  }, [rtState, load]);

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
          <Link className="btn" to={`/teacher/sessions/${sessionId}`}>
            계획
          </Link>
          <Link className="btn" to="/teacher/sessions">
            수업 목록
          </Link>
        </div>
      </div>
      {notice && <p className="error">{notice}</p>}

      <div className="live-grid">
        <div className="live-main">
          {sel && (
            <section className="panel live-focus">
              <div className="row plan-head">
                <h2>
                  {sel.displayName} · {sel.activity ? sel.activity.blockTitle : '활동 없음'}
                  {sel.activity?.unit && ` · ${sel.activity.unit.label}`}
                </h2>
                <button onClick={() => setSelected(null)}>닫기</button>
              </div>
              {sel.activity?.unit ? (
                <LiveInk
                  key={sel.activity.unit.attempt.inkDocumentId}
                  documentId={sel.activity.unit.attempt.inkDocumentId}
                  backgroundAssetId={sel.activity.unit.backgroundAssetId}
                  logicalWidth={sel.activity.unit.logicalWidth}
                  logicalHeight={sel.activity.unit.logicalHeight}
                  maxWidth={900}
                  large
                />
              ) : (
                <p className="muted">문제 풀이 중이 아닙니다.</p>
              )}
              <StudentActions s={sel} busy={busy} review={review} blockCmd={blockCmd} />
            </section>
          )}
          <div className="live-cards">
            {data.students.map((s) => (
              <StudentCard
                key={s.studentId}
                s={s}
                selected={s.studentId === selected}
                onSelect={() => setSelected(s.studentId === selected ? null : s.studentId)}
                busy={busy}
                review={review}
                blockCmd={blockCmd}
              />
            ))}
            {data.students.length === 0 && (
              <p className="muted">이 수업에 학생이 없습니다. 계획 화면에서 학생을 추가하세요.</p>
            )}
          </div>
        </div>
        <aside className="panel live-queue">
          <h2>대기열</h2>
          <QueueGroup title="확인 요청" items={queue.review} onPick={setSelected} badge="warn" />
          <QueueGroup title="수행 과제 없음" items={queue.idle} onPick={setSelected} badge="warn" />
          <QueueGroup title="연결 끊김" items={queue.offline} onPick={setSelected} badge="" />
          <QueueGroup
            title="태블릿 미배정"
            items={queue.unassigned}
            onPick={setSelected}
            badge=""
          />
          <QueueGroup title="계획 미게시" items={queue.noPlan} onPick={setSelected} badge="" />
          <QueueGroup title="오늘 활동 완료" items={queue.done} onPick={setSelected} badge="ok" />
          <p className="muted small">
            질문 버튼·질문 대기열·재방문 약속은 다음 단계(M4-2)에서 열립니다.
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
}: {
  title: string;
  items: LiveStudentDto[];
  onPick: (id: string) => void;
  badge: string;
}) {
  if (items.length === 0) return null;
  return (
    <div className="queue-group">
      <h3>
        {title} <span className={`badge ${badge}`}>{items.length}</span>
      </h3>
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

function StudentCard({
  s,
  selected,
  onSelect,
  busy,
  review,
  blockCmd,
}: {
  s: LiveStudentDto;
  selected: boolean;
  onSelect: () => void;
  busy: string | null;
  review: (s: LiveStudentDto, r: 'PASSED' | 'RETRY' | 'DEFERRED') => void;
  blockCmd: (s: LiveStudentDto, c: 'start' | 'complete' | 'defer') => void;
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
      <StudentActions s={s} busy={busy} review={review} blockCmd={blockCmd} compact />
    </section>
  );
}

function StudentActions({
  s,
  busy,
  review,
  blockCmd,
  compact,
}: {
  s: LiveStudentDto;
  busy: string | null;
  review: (s: LiveStudentDto, r: 'PASSED' | 'RETRY' | 'DEFERRED') => void;
  blockCmd: (s: LiveStudentDto, c: 'start' | 'complete' | 'defer') => void;
  compact?: boolean;
}) {
  const a = s.activity;
  if (!a) return null;
  const u = a.unit;
  const cls = compact ? 'small-cmd' : '';
  return (
    <div className="row live-actions">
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
    </div>
  );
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
      {ink.loading ? (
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
