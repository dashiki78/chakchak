import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  CurrentActivityResponse,
  StrokeStyle,
  UnitAnswerResponse,
  UnitCommandResponse,
  UnitExecutionDto,
} from '@chakchak/contracts';
import { applyOperations, createInkState, visibleStrokes } from '@chakchak/ink';
import { isAnswerVisible, isInkWritable } from '@chakchak/domain';
import { api, ApiError } from '../api/client';
import { assetUrl } from '../api/assets';
import { SaveStatus } from '../components/SaveStatus';
import { ConceptActivity, VideoActivity } from './BlockActivities';
import { HelpButton } from '../components/HelpButton';
import { useAuth } from '../auth/AuthProvider';
import { useRealtimeChannel } from '../realtime/client';
import { InkCanvas, type InkTool } from '../ink/InkCanvas';
import { LeaseBanner } from '../ink/LeaseBanner';
import { useInkDocument } from '../ink/useInkDocument';

const STATUS_LABEL: Record<string, string> = {
  READY: '시작 전',
  SOLVING: '풀이 중',
  SELF_CHECK: '자가채점',
  REVISING: '수정 중',
  AWAITING_REVIEW: '선생님 확인 대기',
  COMPLETED: '완료',
};
const COLORS = ['#172b35', '#1d4ed8', '#b3261e', '#087f75'];
const ZOOMS = [0.75, 1, 1.25, 1.5, 2, 3];
const ANSWER_STYLE_COLOR = '#b3261e';

/**
 * 학생 문제 화면 (03 §6): 문제 배경 + 내 필기 한 캔버스, 펜·지우개·되돌리기·이동·여백 추가,
 * 하단 ‘다 풀었어요’ / ‘✋ 선생님’(M4). 채점 단계에서 정답이 겹침 패널로 열린다. 원래 풀이는 유지된다.
 */
export function LearnPage() {
  const { principal } = useAuth();
  const studentId = principal?.kind === 'STUDENT' ? principal.studentId : null;
  const [data, setData] = useState<CurrentActivityResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [bgUrl, setBgUrl] = useState<string | null>(null);
  const [tool, setTool] = useState<InkTool>('PEN');
  const [color, setColor] = useState(COLORS[0]!);
  const [width, setWidth] = useState(3);
  const [zoom, setZoom] = useState(1);
  const [extraHeight, setExtraHeight] = useState(0);
  const [answer, setAnswer] = useState<UnitAnswerResponse | null>(null);
  const [answerError, setAnswerError] = useState<string | null>(null);
  const [showAnswer, setShowAnswer] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [wrongChoice, setWrongChoice] = useState(false);

  const unit: UnitExecutionDto | undefined = data?.activity?.unit ?? undefined;
  const ink = useInkDocument(unit?.attempt.inkDocumentId ?? null, unit?.attempt.layerId ?? null);
  const writable =
    !!unit && isInkWritable(unit.status) && (ink.snapshot?.writable ?? false) && !ink.leaseBlock;
  const teacherStrokes = ink.otherStrokes.length;

  const load = useCallback(async () => {
    try {
      const d = await api<CurrentActivityResponse>('GET', '/me/current-activity');
      setData(d);
      setError(null);
      const bg = d.activity?.unit?.backgroundAssetId;
      setBgUrl(bg ? await assetUrl(bg) : null);
    } catch (e) {
      setError(e instanceof Error ? e.message : '수업 정보를 불러오지 못했습니다.');
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  // 강사 판정·계획 변경·블록 종료가 서버에서 바뀌면 바로 다시 읽는다 (M4). 내 획(stroke)은 제외.
  useRealtimeChannel(studentId ? `student:${studentId}` : null, (e) => {
    if (e.type === 'activity.changed' && e.reason !== 'stroke') void load();
  });

  // 단위가 바뀌면 보조 상태 초기화
  useEffect(() => {
    setAnswer(null);
    setAnswerError(null);
    setShowAnswer(false);
    setWrongChoice(false);
    setExtraHeight(0);
    setZoom(1);
  }, [unit?.executionId, unit?.attempt.id]);

  // 복원된 획이 이미지 아래로 내려가 있으면 여백을 그만큼 확보 (INK-03)
  useEffect(() => {
    if (!unit) return;
    let maxY = 0;
    for (const s of ink.strokes) for (const p of s.points) if (p.y > maxY) maxY = p.y;
    const need = Math.max(0, maxY + 40 - unit.logicalHeight);
    if (need > extraHeight)
      setExtraHeight(Math.ceil(need / (unit.logicalHeight / 2)) * (unit.logicalHeight / 2));
  }, [ink.strokes, unit, extraHeight]);

  // 채점 단계에서 정답 불러오기
  useEffect(() => {
    if (!unit || !isAnswerVisible(unit.status) || answer || answerError) return;
    api<UnitAnswerResponse>('GET', `/units/${unit.executionId}/answer`)
      .then((a) => {
        setAnswer(a);
        setShowAnswer(unit.status === 'SELF_CHECK');
      })
      .catch((e) => setAnswerError(e instanceof Error ? e.message : '정답을 불러오지 못했습니다.'));
  }, [unit, answer, answerError]);

  const answerStrokes = useMemo(() => {
    if (!answer) return [];
    const st = applyOperations(createInkState(), answer.operations);
    // 정답 획은 빨간색 계열로 구분해 표시 (원래 색은 보존된 op에 남아 있다)
    return visibleStrokes(st).map((s) => ({
      ...s,
      style: { ...s.style, color: ANSWER_STYLE_COLOR },
    }));
  }, [answer]);

  async function run(label: string, fn: () => Promise<void>) {
    setBusy(label);
    setNotice(null);
    try {
      await fn();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'REVISION_CONFLICT') {
        setNotice(e.message);
        await load();
      } else setNotice(e instanceof Error ? e.message : '실패했습니다.');
    } finally {
      setBusy(null);
    }
  }

  const complete = () =>
    run('complete', async () => {
      if (!unit) return;
      const ok = await ink.flush();
      if (!ok)
        throw new Error(
          '필기를 아직 서버에 저장하지 못했습니다. 연결을 확인한 뒤 다시 눌러 주세요.',
        );
      // 첫 획에서 서버가 READY→SOLVING으로 바꾸며 revision을 올리므로 최신 revision을 먼저 읽는다
      const fresh = await api<{ unit: UnitExecutionDto }>('GET', `/units/${unit.executionId}`);
      const r = await api<UnitCommandResponse>(
        'POST',
        `/units/${unit.executionId}/complete`,
        { expectedRevision: fresh.unit.revision, inkLatestSeq: ink.latestSeq },
        { idempotencyKey: crypto.randomUUID() },
      );
      setData((d) => (d?.activity ? { ...d, activity: { ...d.activity, unit: r.unit } } : d));
    });

  const selfCheck = (result: 'CORRECT' | 'INCORRECT', revise: 'CONTINUE' | 'FRESH' = 'CONTINUE') =>
    run('selfcheck', async () => {
      if (!unit) return;
      const r = await api<UnitCommandResponse>(
        'POST',
        `/units/${unit.executionId}/self-check`,
        { expectedRevision: unit.revision, result, revise },
        { idempotencyKey: crypto.randomUUID() },
      );
      if (r.unit.status === 'COMPLETED' || r.blockCompleted) {
        setNotice(result === 'CORRECT' ? '잘했어요! 다음 활동으로 넘어갑니다.' : null);
        await load();
      } else {
        setData((d) => (d?.activity ? { ...d, activity: { ...d.activity, unit: r.unit } } : d));
        if (r.unit.status === 'REVISING')
          setNotice(
            revise === 'CONTINUE'
              ? '이전 풀이 위에 이어서 고쳐 보세요.'
              : '새 페이지에서 다시 풀어 보세요.',
          );
        if (r.unit.status === 'AWAITING_REVIEW') setNotice('선생님이 확인할 때까지 기다려 주세요.');
      }
    });

  if (error)
    return (
      <section className="panel">
        <p className="error">{error}</p>
        <button onClick={() => void load()}>다시 시도</button>
      </section>
    );
  if (!data) return <p className="muted">불러오는 중…</p>;
  if (!data.session)
    return (
      <section className="panel">
        <h1>오늘 수업</h1>
        <p className="muted">예정된 수업이 없습니다.</p>
      </section>
    );

  const a = data.activity;
  if (a && a.blockKind === 'CONCEPT') {
    return (
      <div className="learn">
        <ConceptActivity activity={a} onRefresh={load} />
        <Outline data={data} current={a.blockExecutionId} />
      </div>
    );
  }
  if (a && a.blockKind === 'VIDEO' && a.video) {
    return (
      <div className="learn">
        <VideoActivity
          key={a.blockExecutionId}
          activity={a}
          onRefresh={load}
          onCompleted={async () => {
            setNotice('다음 활동으로 넘어갑니다.');
            await load();
          }}
        />
        <Outline data={data} current={a.blockExecutionId} />
      </div>
    );
  }
  if (!a || !unit) {
    const done = data.outline.length > 0 && data.outline.every((o) => o.status === 'COMPLETED');
    return (
      <section className="panel">
        <div className="topbar">
          <h1>오늘 수업 · {data.session.localDate}</h1>
          <button onClick={() => void load()}>새로고침</button>
        </div>
        {done ? (
          <p className="status">오늘 배정된 활동을 모두 마쳤어요. 선생님의 안내를 기다려 주세요.</p>
        ) : a ? (
          <p className="warn-box">
            이 활동({a.blockTitle})은 지금 열 수 없습니다. 선생님께 말씀해 주세요.
          </p>
        ) : (
          <p className="muted">
            아직 배정된 문제가 없습니다. 선생님이 수업을 준비하면 여기에 표시됩니다.
          </p>
        )}
        {data.outline.length > 0 && <Outline data={data} current={null} />}
      </section>
    );
  }

  const style: StrokeStyle = { tool: 'PEN', color, width };
  const canComplete =
    writable &&
    ink.strokes.length > 0 &&
    ink.pendingCount === 0 &&
    ink.saveState === 'SERVER_SAVED' &&
    busy === null;

  return (
    <div className="learn">
      <div className="learn-bar">
        <div>
          <strong>{a.blockTitle}</strong>
          <span className="muted small">
            {' '}
            · {unit.label}
            {a.unitPosition &&
              a.unitPosition.total > 1 &&
              ` (${a.unitPosition.index + 1}/${a.unitPosition.total})`}{' '}
            · {a.position.index + 1}/{a.position.total} · {STATUS_LABEL[unit.status] ?? unit.status}
            {unit.attempt.attemptNo > 1 && ` · ${unit.attempt.attemptNo}번째 시도`}
          </span>
        </div>
        <div className="row">
          {teacherStrokes > 0 && (
            <span className="badge draft" data-teacher-strokes={teacherStrokes}>
              선생님 첨삭 {teacherStrokes}
            </span>
          )}
          {ink.restoredPending > 0 && ink.pendingCount > 0 && (
            <span className="badge warn">저장 안 된 획 {ink.pendingCount}개 다시 보내는 중</span>
          )}
          <SaveStatus
            state={ink.saveState}
            detail={ink.pendingCount ? `미전송 ${ink.pendingCount}` : undefined}
          />
          <button onClick={() => void load()} title="새로고침">
            ↻
          </button>
        </div>
      </div>

      {writable && (
        <div className="toolbar learn-tools">
          <button className={tool === 'PEN' ? 'active' : ''} onClick={() => setTool('PEN')}>
            펜
          </button>
          <button className={tool === 'ERASER' ? 'active' : ''} onClick={() => setTool('ERASER')}>
            지우개
          </button>
          <button
            className={tool === 'PAN' ? 'active' : ''}
            onClick={() => setTool('PAN')}
            title="마우스로 화면 이동"
          >
            이동
          </button>
          <span className="sep" />
          {COLORS.map((c) => (
            <button
              key={c}
              className={`swatch ${color === c ? 'active' : ''}`}
              style={{ background: c }}
              onClick={() => {
                setColor(c);
                setTool('PEN');
              }}
              aria-label={`색 ${c}`}
            />
          ))}
          <input
            type="range"
            min={2}
            max={10}
            value={width}
            onChange={(e) => setWidth(Number(e.target.value))}
            aria-label="굵기"
          />
          <span className="sep" />
          <button onClick={ink.undo} disabled={!ink.canUndo}>
            ↶
          </button>
          <button onClick={ink.redo} disabled={!ink.canRedo}>
            ↷
          </button>
          <span className="sep" />
          <button
            onClick={() => setZoom((z) => ZOOMS[Math.max(0, ZOOMS.indexOf(nearest(z)) - 1)] ?? z)}
            disabled={zoom <= ZOOMS[0]!}
          >
            −
          </button>
          <span className="zoom">{Math.round(zoom * 100)}%</span>
          <button
            onClick={() =>
              setZoom((z) => ZOOMS[Math.min(ZOOMS.length - 1, ZOOMS.indexOf(nearest(z)) + 1)] ?? z)
            }
            disabled={zoom >= ZOOMS[ZOOMS.length - 1]!}
          >
            +
          </button>
          <button onClick={() => setExtraHeight((h) => h + unit.logicalHeight / 2)}>
            여백 추가
          </button>
        </div>
      )}

      {unit && isInkWritable(unit.status) && (
        <LeaseBanner
          block={ink.leaseBlock}
          pendingCount={ink.pendingCount}
          busy={busy !== null}
          onTakeover={() => void run('takeover', async () => void (await ink.takeover()))}
        />
      )}
      {ink.error && <p className="error">{ink.error}</p>}
      {ink.ready && (
        <InkCanvas
          logicalWidth={unit.logicalWidth}
          logicalHeight={unit.logicalHeight}
          extraHeight={extraHeight}
          backgroundUrl={bgUrl}
          strokes={ink.strokes}
          overlayStrokes={showAnswer ? [...ink.otherStrokes, ...answerStrokes] : ink.otherStrokes}
          tool={tool}
          style={style}
          zoom={zoom}
          onZoomChange={setZoom}
          readOnly={!writable}
          onStroke={ink.addStroke}
          onErase={ink.eraseStrokes}
          maxHeight="calc(100vh - 250px)"
        />
      )}
      {!ink.ready && <p className="muted">필기 불러오는 중…</p>}

      {notice && <p className="status">{notice}</p>}

      {unit.status === 'SELF_CHECK' && (
        <section className="panel answer-sheet">
          <div className="topbar">
            <h2>정답을 보고 스스로 채점하세요</h2>
            <HelpButton studentId={studentId} compact />
            {answer && (
              <button onClick={() => setShowAnswer((v) => !v)}>
                {showAnswer ? '정답 숨기기' : '정답 겹쳐 보기'}
              </button>
            )}
          </div>
          {answerError && <p className="error">{answerError}</p>}
          {answer && answer.answerMode === 'TEACHER_DIRECT' && (
            <p className="muted small">
              이 문제는 선생님이 직접 확인합니다. 내 풀이가 맞다고 생각하면 ‘맞았어요’를 누르세요.
            </p>
          )}
          {answer && answer.operations.length > 0 && (
            <p className="muted small">
              빨간 획이 선생님의 손글씨 정답입니다. 내 풀이는 그대로 남아 있어요.
            </p>
          )}
          {!wrongChoice ? (
            <div className="row">
              <button
                className="primary"
                disabled={busy !== null}
                onClick={() => void selfCheck('CORRECT')}
              >
                맞았어요
              </button>
              <button disabled={busy !== null} onClick={() => setWrongChoice(true)}>
                틀렸어요
              </button>
            </div>
          ) : (
            <div className="row">
              <span className="muted small">어떻게 고칠까요?</span>
              <button
                className="primary"
                disabled={busy !== null}
                onClick={() => void selfCheck('INCORRECT', 'CONTINUE')}
              >
                이어서 고치기
              </button>
              <button disabled={busy !== null} onClick={() => void selfCheck('INCORRECT', 'FRESH')}>
                새로 풀기
              </button>
              <button disabled={busy !== null} onClick={() => setWrongChoice(false)}>
                취소
              </button>
            </div>
          )}
        </section>
      )}

      {unit.status === 'AWAITING_REVIEW' && (
        <section className="panel answer-sheet">
          <h2>선생님 확인을 기다리는 중</h2>
          <HelpButton studentId={studentId} compact />
          <p className="muted small">
            자가채점 결과:{' '}
            {unit.attempt.selfResult === 'CORRECT'
              ? '맞았어요'
              : unit.attempt.selfResult === 'INCORRECT'
                ? '틀렸어요'
                : '-'}
            . 선생님이 확인하면 다음으로 넘어갑니다. 새로고침(↻)으로 상태를 확인하세요.
          </p>
          {answer && (
            <button onClick={() => setShowAnswer((v) => !v)}>
              {showAnswer ? '정답 숨기기' : '정답 겹쳐 보기'}
            </button>
          )}
        </section>
      )}

      {(writable || unit.status === 'REVISING') && (
        <div className="learn-actions">
          <button className="primary big" disabled={!canComplete} onClick={() => void complete()}>
            {busy === 'complete' ? '확인 중…' : '다 풀었어요'}
          </button>
          <HelpButton studentId={studentId} />
          {!canComplete &&
            writable &&
            ink.strokes.length > 0 &&
            ink.saveState !== 'SERVER_SAVED' && (
              <span className="muted small">필기 저장이 끝나면 누를 수 있어요.</span>
            )}
          {writable && ink.strokes.length === 0 && (
            <span className="muted small">문제 위에 풀이를 쓴 뒤 눌러 주세요.</span>
          )}
          {unit.status === 'REVISING' && answer && (
            <button onClick={() => setShowAnswer((v) => !v)}>
              {showAnswer ? '정답 숨기기' : '정답 겹쳐 보기'}
            </button>
          )}
        </div>
      )}

      <Outline data={data} current={a.blockExecutionId} />
    </div>
  );
}

function nearest(z: number) {
  return ZOOMS.reduce((best, v) => (Math.abs(v - z) < Math.abs(best - z) ? v : best), ZOOMS[0]!);
}

function Outline({ data, current }: { data: CurrentActivityResponse; current: string | null }) {
  if (data.outline.length === 0) return null;
  return (
    <ol className="outline">
      {data.outline.map((o) => (
        <li key={o.blockExecutionId} className={current === o.blockExecutionId ? 'current' : ''}>
          {o.blockTitle}
          <span className="muted small">
            {' '}
            · {o.status === 'COMPLETED' ? '완료' : o.status === 'ACTIVE' ? '진행 중' : '대기'}
          </span>
        </li>
      ))}
    </ol>
  );
}
