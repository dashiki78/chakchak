import { useCallback, useEffect, useState } from 'react';
import type { HelpRequestDto, StudentHelpStateResponse } from '@chakchak/contracts';
import { api, ApiError } from '../api/client';
import { useRealtimeChannel } from '../realtime/client';

function fmt(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}

/**
 * 학생의 ‘✋ 선생님’ 한 번 누르기 (HELP-01, 03 §6). 본문 입력 없이 서버가 현재 단위·시도를 붙인다.
 * 요청 뒤에는 작은 바에 대기 시간·읽음·재방문 약속·지도 중을 그대로 보여 준다 (03 §7). 취소는 읽음 전후만.
 */
export function HelpButton({
  studentId,
  compact,
  unitExecutionId,
  requestId,
}: {
  studentId: string | null;
  compact?: boolean;
  /** 지금 보고 있는 단위. 주면 그 단위의 요청만 바로 보여 주고, 없으면 새로 요청할 수 있다 (대체학습 중 새 질문, FALL-03) */
  unitExecutionId?: string | null;
  /** 특정 요청(원래 질문)을 읽기 전용 바로만 보여 준다 */
  requestId?: string | null;
}) {
  const [state, setState] = useState<StudentHelpStateResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());

  const load = useCallback(async () => {
    try {
      setState(await api<StudentHelpStateResponse>('GET', '/me/help-requests'));
    } catch {
      // 다음 이벤트·폴링에서 다시
    }
  }, []);
  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), 30_000);
    return () => window.clearInterval(t);
  }, [load]);
  useRealtimeChannel(studentId ? `student:${studentId}` : null, (e) => {
    if (e.type === 'help.changed') void load();
  });
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);

  const active: HelpRequestDto | undefined = requestId
    ? state?.active.find((r) => r.id === requestId)
    : unitExecutionId
      ? state?.active.find((r) => r.unitExecutionId === unitExecutionId)
      : state?.active[0];
  const intervention = requestId ? null : (state?.intervention ?? null);

  const request = async () => {
    setBusy(true);
    setError(null);
    try {
      await api<HelpRequestDto>(
        'POST',
        '/help-requests',
        {},
        { idempotencyKey: crypto.randomUUID() },
      );
      await load();
    } catch (e) {
      setError(e instanceof ApiError || e instanceof Error ? e.message : '요청하지 못했습니다.');
    } finally {
      setBusy(false);
    }
  };
  const cancel = async () => {
    if (!active) return;
    setBusy(true);
    setError(null);
    try {
      await api('POST', `/help-requests/${active.id}/cancel`, undefined, {
        idempotencyKey: crypto.randomUUID(),
      });
      await load();
    } catch (e) {
      setError(e instanceof ApiError || e instanceof Error ? e.message : '취소하지 못했습니다.');
    } finally {
      setBusy(false);
    }
  };

  if (intervention) {
    return (
      <div className="help-bar in-service" data-help="IN_SERVICE">
        <strong>선생님이 함께 보는 중</strong>
        <span className="muted small">
          {' '}
          · {intervention.teacherName} ·{' '}
          {fmt(Math.max(0, (now - new Date(intervention.startedAt).getTime()) / 1000))}
        </span>
      </div>
    );
  }
  if (requestId && !active) return null;
  if (active) {
    const waited = Math.max(0, (now - new Date(active.requestedAt).getTime()) / 1000);
    const promised = active.promisedAt ? new Date(active.promisedAt) : null;
    return (
      <div className={`help-bar ${requestId ? 'origin' : ''}`} data-help={active.status}>
        <strong>
          {requestId && '원래 문제 · '}
          {active.status === 'IN_SERVICE'
            ? '선생님이 함께 보는 중'
            : active.kind === 'REVIEW'
              ? '확인 요청 보냄'
              : '선생님께 요청했어요'}
          {active.status === 'ACKNOWLEDGED' && ' · 선생님이 확인했어요'}
        </strong>
        <span className="muted small">
          {' '}
          · {fmt(waited)} 대기
          {promised &&
            ` · ${promised.getTime() > now ? `${promised.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })}쯤 오실 거예요` : '곧 오실 거예요'}`}
        </span>
        {active.status !== 'IN_SERVICE' && !requestId && (
          <button className="small-link" disabled={busy} onClick={() => void cancel()}>
            취소
          </button>
        )}
        {error && <span className="error small"> {error}</span>}
      </div>
    );
  }
  return (
    <span className="help-wrap">
      <button
        className={compact ? '' : 'big'}
        disabled={busy || !studentId}
        onClick={() => void request()}
        data-help="NONE"
      >
        ✋ 선생님
      </button>
      {error && <span className="error small"> {error}</span>}
    </span>
  );
}
