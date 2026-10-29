import { useEffect, useRef, useState } from 'react';
import type { BlockActivityDto, BlockCommandResponse } from '@chakchak/contracts';
import { api, ApiError } from '../api/client';
import { VideoPlayer } from '../components/VideoPlayer';

/**
 * 개념 설명 활동 (02 §3): 학생은 기다리거나 설명을 듣는다. 시작·종료는 강사가 기록한다.
 * 학생 화면의 버튼으로는 완료되지 않으며, 몇 초마다 서버 상태를 다시 읽어 다음 블록으로 넘어간다.
 */
export function ConceptActivity({
  activity,
  onRefresh,
}: {
  activity: BlockActivityDto;
  onRefresh: () => Promise<void>;
}) {
  useEffect(() => {
    const t = window.setInterval(() => void onRefresh(), 10_000); // 실시간 알림의 보조
    return () => window.clearInterval(t);
  }, [onRefresh]);
  const started = activity.status === 'ACTIVE';
  return (
    <section className="panel concept-panel">
      <div className="learn-bar">
        <div>
          <strong>{activity.blockTitle}</strong>
          <span className="muted small">
            {' '}
            · 개념 설명 · {activity.position.index + 1}/{activity.position.total} ·{' '}
            {started ? '설명 중' : '선생님을 기다리는 중'}
          </span>
        </div>
        <button onClick={() => void onRefresh()} title="새로고침">
          ↻
        </button>
      </div>
      <div className="concept-body">
        <h1>{started ? '선생님이 설명 중이에요' : '선생님의 설명을 기다리고 있어요'}</h1>
        {activity.concept?.studentNotes && (
          <p className="concept-notes">{activity.concept.studentNotes}</p>
        )}
        <p className="muted">
          {started
            ? '설명이 끝나면 선생님이 다음 활동으로 넘겨 줍니다.'
            : '선생님이 오시면 설명이 시작됩니다. 이 화면은 그대로 두세요.'}
        </p>
      </div>
    </section>
  );
}

/**
 * 동영상 활동 (02 §3): 지정 구간 재생, 재생 위치 서버 저장·복원, ‘다 봤어요’로 완료.
 * 재생 실패는 완료로 표시하지 않고 다시 시도·선생님 요청을 안내한다.
 */
export function VideoActivity({
  activity,
  onCompleted,
  onRefresh,
}: {
  activity: BlockActivityDto;
  onCompleted: () => Promise<void>;
  onRefresh: () => Promise<void>;
}) {
  const video = activity.video!;
  const [position, setPosition] = useState(video.positionSec);
  const [reachedEnd, setReachedEnd] = useState(false);
  const [saveState, setSaveState] = useState<'IDLE' | 'SAVING' | 'SAVED' | 'ERROR'>('IDLE');
  const [playError, setPlayError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [retryKey, setRetryKey] = useState(0);
  const revision = useRef(activity.revision);
  const lastSent = useRef<number | null>(null);

  const sendProgress = async (sec: number, failed = false) => {
    if (!failed && lastSent.current === sec) return;
    lastSent.current = sec;
    setSaveState('SAVING');
    try {
      const r = await api<BlockCommandResponse>(
        'POST',
        `/block-executions/${activity.blockExecutionId}/video/progress`,
        {
          positionSec: sec,
          ...(failed ? { playbackFailed: true } : {}),
        },
      );
      revision.current = r.revision;
      setSaveState('SAVED');
    } catch {
      setSaveState('ERROR');
    }
  };

  // 화면을 떠날 때 마지막 위치 저장 시도
  useEffect(() => {
    const flush = () => {
      const body = JSON.stringify({ positionSec: position });
      navigator.sendBeacon?.(
        `/api/v1/block-executions/${activity.blockExecutionId}/video/progress`,
        new Blob([body], { type: 'application/json' }),
      );
    };
    window.addEventListener('pagehide', flush);
    return () => window.removeEventListener('pagehide', flush);
  }, [activity.blockExecutionId, position]);

  const complete = async () => {
    setBusy(true);
    setNotice(null);
    try {
      await api<BlockCommandResponse>(
        'POST',
        `/block-executions/${activity.blockExecutionId}/video/complete`,
        { expectedRevision: revision.current, positionSec: position },
        { idempotencyKey: crypto.randomUUID() },
      );
      await onCompleted();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'REVISION_CONFLICT') {
        setNotice(e.message);
        await onRefresh();
      } else setNotice(e instanceof Error ? e.message : '완료 처리에 실패했습니다.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="panel video-panel">
      <div className="learn-bar">
        <div>
          <strong>{activity.blockTitle}</strong>
          <span className="muted small">
            {' '}
            · 동영상 · {activity.position.index + 1}/{activity.position.total}
            {video.endSec !== null && ` · ${fmt(video.startSec)}–${fmt(video.endSec)}`}
          </span>
        </div>
        <div className="row">
          <span className="muted small" data-progress-state={saveState}>
            {saveState === 'SAVED'
              ? `재생 위치 저장됨 (${fmt(position)})`
              : saveState === 'SAVING'
                ? '저장 중…'
                : saveState === 'ERROR'
                  ? '위치 저장 실패'
                  : video.positionSavedAt
                    ? `${fmt(video.positionSec)}부터 이어 보기`
                    : ''}
          </span>
          <button onClick={() => void onRefresh()} title="새로고침">
            ↻
          </button>
        </div>
      </div>
      {video.studentNotes && <p className="concept-notes">{video.studentNotes}</p>}
      <div className="video-host">
        <VideoPlayer
          key={retryKey}
          source={video.source}
          startSec={video.startSec}
          endSec={video.endSec}
          initialPositionSec={video.positionSec}
          onProgress={(sec, atEnd) => {
            setPosition(sec);
            if (atEnd) setReachedEnd(true);
            void sendProgress(sec);
          }}
          onError={(msg) => {
            setPlayError(msg);
            void sendProgress(position, true);
          }}
        />
      </div>
      {playError && (
        <div className="warn-box">
          {playError} 영상을 다 본 것으로 처리되지 않습니다.{' '}
          <button
            className="small-link"
            onClick={() => {
              setPlayError(null);
              setRetryKey((k) => k + 1);
            }}
          >
            다시 시도
          </button>{' '}
          계속 안 되면 선생님께 말씀해 주세요.
        </div>
      )}
      {notice && <p className="status">{notice}</p>}
      <div className="learn-actions">
        <button
          className="primary big"
          disabled={busy || !!playError}
          onClick={() => void complete()}
        >
          {busy ? '처리 중…' : '다 봤어요'}
        </button>
        {!reachedEnd && !playError && (
          <span className="muted small">
            끝까지 보지 않아도 누를 수 있어요. 다 본 것과 이해한 것은 다르니 모르는 부분은 선생님께
            물어보세요.
          </span>
        )}
        {reachedEnd && <span className="status">지정한 구간을 다 봤어요.</span>}
      </div>
    </section>
  );
}

function fmt(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}
