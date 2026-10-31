import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AcquireLeaseResponse,
  InkOperation,
  InkOperationsAck,
  InkPoint,
  InkSnapshotResponse,
  StrokeStyle,
} from '@chakchak/contracts';
import {
  applyOperation,
  createInkState,
  visibleStrokes,
  type AppliedOp,
  type InkState,
  type Stroke,
} from '@chakchak/ink';
import { api, ApiError, NetworkError } from '../api/client';
import type { SaveState } from '../components/SaveStatus';
import { realtime } from '../realtime/client';
import { clearOutbox, loadOutbox, saveOutbox } from './outbox';

const FLUSH_MS = 250;
const MAX_OPS_PER_FLUSH = 100;

type UndoEntry = { kind: 'add'; strokeId: string } | { kind: 'erase'; strokeIds: string[] };

/** 다른 기기가 이 레이어의 작성 lease를 쥐고 있다 (INK-06). 그동안 이 기기는 읽기 전용이다. */
export interface LeaseBlock {
  holderLabel: string;
  expiresAt: string;
  /** 내가 쓰던 중 다른 기기가 인계받았다 (처음부터 막힌 것과 문구를 구분) */
  lostToOther: boolean;
}

/** 실시간 연결이 있으면 WS로, 아니면(또는 연결 오류면) 같은 계약의 HTTP로 보낸다 (06 §2). */
async function sendOps(
  documentId: string,
  layerId: string,
  clientId: string,
  operations: InkOperation[],
): Promise<InkOperationsAck> {
  if (realtime.connected) {
    const r = await realtime.request({
      type: 'ink.operations',
      documentId,
      layerId,
      clientId,
      operations,
    });
    if (r.type === 'ink.ack') return r;
    if (r.type === 'error' && r.code !== 'INTERNAL')
      throw new ApiError(400, r.code, r.message, '', r.retryable, r.details);
    // 연결 문제는 HTTP로 재시도
  }
  return api<InkOperationsAck>('POST', `/ink/${documentId}/operations`, {
    layerId,
    clientId,
    operations,
  });
}

export interface InkDocumentHandle {
  loading: boolean;
  /** 지금의 documentId·layerId로 snapshot을 다 읽었다. 레이어가 바뀐 직후의 한 렌더를 쓰기 가능으로 보이지 않게 한다 */
  ready: boolean;
  error: string | null;
  snapshot: InkSnapshotResponse | null;
  /** 내 레이어의 획 (layerId가 null이면 모든 레이어) */
  strokes: Stroke[];
  /** 다른 레이어의 획 (교사 첨삭 등). 지우개 대상이 아니다 */
  otherStrokes: Stroke[];
  saveState: SaveState;
  /** 아웃박스 + 전송 중 op 수. 0이고 saveState가 SERVER_SAVED일 때만 서버와 일치한다. */
  pendingCount: number;
  /** 서버가 마지막으로 알려 준 server seq (워터마크). ‘다 풀었어요’에 보낸다. */
  latestSeq: number;
  /** 로컬에 복원된 미전송 op가 있었는지 (INK-05 복구 안내용) */
  restoredPending: number;
  canUndo: boolean;
  canRedo: boolean;
  addStroke: (style: StrokeStyle, points: InkPoint[]) => void;
  eraseStrokes: (ids: string[]) => void;
  undo: () => void;
  redo: () => void;
  /** 미전송 op를 지금 보내고 끝날 때까지 기다린다. 실패하면 false. */
  flush: () => Promise<boolean>;
  reload: () => Promise<void>;
  /** 다른 기기가 작성 중이어서 이 기기가 읽기 전용인 상태. null이면 쓸 수 있다 */
  leaseBlock: LeaseBlock | null;
  /** 다른 기기의 lease를 명시적으로 가져온다. 성공하면 미전송 op를 이어서 보낸다 */
  takeover: () => Promise<boolean>;
}

/**
 * ink 문서 하나의 클라이언트 상태.
 * 로컬 적용 → IndexedDB 아웃박스 → 250ms 묶음 전송 → ACK로 제거. ACK 전에는 SERVER_SAVED를 표시하지 않는다.
 * 새로고침·탭 종료 후에는 아웃박스의 clientId·clientSeq·미전송 op를 복원해 이어서 보낸다(INK-05).
 */
export function useInkDocument(
  documentId: string | null,
  layerId: string | null,
): InkDocumentHandle {
  const [snapshot, setSnapshot] = useState<InkSnapshotResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const [saveState, setSaveState] = useState<SaveState>('SERVER_SAVED');
  const [pendingCount, setPendingCount] = useState(0);
  const [latestSeq, setLatestSeq] = useState(0);
  const [restoredPending, setRestoredPending] = useState(0);
  const [undoLen, setUndoLen] = useState(0);
  const [redoLen, setRedoLen] = useState(0);
  const [leaseBlock, setLeaseBlock] = useState<LeaseBlock | null>(null);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const myLeaseId = useRef<string | null>(null);
  const leaseTimer = useRef<number | null>(null);
  const layerRef = useRef<string | null>(layerId);
  layerRef.current = layerId;

  /** 다른 기기의 lease로 막힘. 만료 시각이 지나면 자동으로 풀어 다시 시도할 수 있게 한다 */
  const block = (b: LeaseBlock | null) => {
    setLeaseBlock(b);
    if (leaseTimer.current !== null) window.clearTimeout(leaseTimer.current);
    leaseTimer.current = null;
    if (b) {
      const ms = new Date(b.expiresAt).getTime() - Date.now();
      leaseTimer.current = window.setTimeout(
        () => {
          leaseTimer.current = null;
          setLeaseBlock(null);
          if (outbox.current.length) schedule(0);
        },
        Math.max(500, ms + 250),
      );
    }
  };

  const stateRef = useRef<InkState>(createInkState());
  const outbox = useRef<InkOperation[]>([]);
  const inflight = useRef<InkOperation[] | null>(null);
  const clientId = useRef<string>(crypto.randomUUID());
  const clientSeq = useRef(0);
  const undoStack = useRef<UndoEntry[]>([]);
  const redoStack = useRef<UndoEntry[]>([]);
  const timer = useRef<number | null>(null);
  const retryDelay = useRef(1000);
  const docRef = useRef<string | null>(null);
  const flushWaiters = useRef<((ok: boolean) => void)[]>([]);
  const latestSeqRef = useRef(0);
  const reloadRef = useRef<() => Promise<void>>(async () => undefined);
  const setSeq = (n: number) => {
    latestSeqRef.current = Math.max(latestSeqRef.current, n);
    setLatestSeq(latestSeqRef.current);
  };

  const bump = () => setVersion((v) => v + 1);
  const syncCounters = () => {
    setPendingCount(outbox.current.length + (inflight.current?.length ?? 0));
    setUndoLen(undoStack.current.length);
    setRedoLen(redoStack.current.length);
  };
  const persist = () => {
    const id = docRef.current;
    if (!id) return;
    const pending = [...(inflight.current ?? []), ...outbox.current];
    if (pending.length === 0) void clearOutbox(id);
    else
      void saveOutbox({
        documentId: id,
        clientId: clientId.current,
        clientSeq: clientSeq.current,
        pending,
        updatedAt: Date.now(),
      });
  };
  const settle = (ok: boolean) => {
    const ws = flushWaiters.current;
    flushWaiters.current = [];
    for (const w of ws) w(ok);
  };

  const flush = useCallback(async (): Promise<boolean> => {
    const id = docRef.current;
    if (!id || !layerId) return true;
    if (inflight.current) return new Promise((r) => flushWaiters.current.push(r));
    if (outbox.current.length === 0) return true;
    const batch = outbox.current.splice(0, MAX_OPS_PER_FLUSH);
    inflight.current = batch;
    setSaveState('SYNCING');
    syncCounters();
    try {
      const ack = await sendOps(id, layerId, clientId.current, batch);
      inflight.current = null;
      retryDelay.current = 1000;
      if (ack.leaseId) myLeaseId.current = ack.leaseId;
      setSeq(ack.serverSeq);
      syncCounters();
      persist();
      if (outbox.current.length) return flush();
      setSaveState('SERVER_SAVED');
      settle(true);
      return true;
    } catch (e) {
      outbox.current.unshift(...batch); // 실패한 묶음은 순서를 지켜 앞에 되돌린다
      inflight.current = null;
      syncCounters();
      persist();
      if (e instanceof NetworkError || (e instanceof ApiError && e.retryable)) {
        setSaveState('OFFLINE');
        schedule(retryDelay.current);
        retryDelay.current = Math.min(retryDelay.current * 2, 15_000);
      } else if (e instanceof ApiError && e.code === 'WRITE_LEASE_REQUIRED') {
        // 다른 기기가 작성 중 (INK-06). op는 아웃박스에 그대로 두고, 인계받으면 이어서 보낸다. 조용히 버리지 않는다
        const d = (e.details ?? {}) as { holderLabel?: string; expiresAt?: string };
        setSaveState('LOCAL_ONLY');
        block({
          holderLabel: d.holderLabel ?? '다른 기기',
          expiresAt: d.expiresAt ?? new Date(Date.now() + 90_000).toISOString(),
          lostToOther: myLeaseId.current !== null,
        });
      } else {
        setSaveState('ERROR');
        setError(e instanceof Error ? e.message : '저장에 실패했습니다.');
      }
      settle(false);
      return false;
    }
  }, [layerId]);

  const schedule = useCallback(
    (ms: number) => {
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => {
        timer.current = null;
        void flush();
      }, ms);
    },
    [flush],
  );

  const reload = useCallback(async () => {
    if (!documentId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [snap, saved] = await Promise.all([
        api<InkSnapshotResponse>('GET', `/ink/${documentId}/snapshot`),
        loadOutbox(documentId),
      ]);
      if (docRef.current !== documentId) return;
      const st = createInkState();
      for (const op of snap.operations) applyOperation(st, op);
      // 아웃박스 복원: 이 기기의 clientId·seq를 이어 쓰고, 미전송 op를 로컬에 다시 적용한다 (ADD 중복은 reducer가 무시)
      if (saved) {
        clientId.current = saved.clientId;
        clientSeq.current = Math.max(clientSeq.current, saved.clientSeq);
        const already = new Set(snap.operations.map((o) => o.operationId));
        const pending = saved.pending.filter((o) => !already.has(o.operationId));
        if (layerId) for (const op of pending) applyOperation(st, { ...op, layerId } as AppliedOp);
        outbox.current = pending;
        setRestoredPending(pending.length);
      } else {
        outbox.current = [];
        setRestoredPending(0);
      }
      stateRef.current = st;
      setSnapshot(snap);
      setLoadedKey(`${documentId}:${layerId ?? ''}`);
      latestSeqRef.current = snap.latestSeq;
      setLatestSeq(snap.latestSeq);
      if (snap.lease && snap.writableLayerId === layerId) {
        if (snap.lease.heldByMe) {
          myLeaseId.current = snap.lease.leaseId;
          block(null);
        } else
          block({
            holderLabel: snap.lease.holderLabel,
            expiresAt: snap.lease.expiresAt,
            lostToOther: false,
          });
      } else block(null);
      bump();
      syncCounters();
      if (outbox.current.length) {
        setSaveState('LOCAL_ONLY');
        schedule(0);
      } else {
        setSaveState('SERVER_SAVED');
        if (saved) void clearOutbox(documentId);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : '필기 문서를 불러오지 못했습니다.');
    } finally {
      setLoading(false);
    }
  }, [documentId, layerId, schedule]);

  useEffect(() => {
    docRef.current = documentId;
    outbox.current = [];
    inflight.current = null;
    undoStack.current = [];
    redoStack.current = [];
    clientId.current = crypto.randomUUID();
    clientSeq.current = 0;
    stateRef.current = createInkState();
    myLeaseId.current = null;
    block(null);
    setSnapshot(null);
    setLoadedKey(null);
    setSaveState('SERVER_SAVED');
    latestSeqRef.current = 0;
    setLatestSeq(0);
    syncCounters();
    bump();
    void reload();
  }, [reload, documentId]);
  useEffect(() => {
    reloadRef.current = reload;
  }, [reload]);

  // 실시간: 다른 기기·레이어의 op를 받아 적용한다. seq 틈이 있으면 snapshot을 다시 읽는다 (SYNC-03).
  useEffect(() => {
    if (!documentId) return;
    return realtime.subscribe(`ink:${documentId}`, (e) => {
      if (e.type === 'subscribed') {
        // (재)구독 성공: 서버의 latest_seq가 내가 아는 것보다 크면 끊긴 사이 놓친 op가 있다 → snapshot으로 따라잡기 (SYNC-02/04)
        if (e.cursor !== null && e.cursor > latestSeqRef.current) void reloadRef.current();
        return;
      }
      if (e.type === 'ink.lease_changed') {
        if (e.layerId !== layerRef.current) return;
        if (e.leaseId === myLeaseId.current) block(null);
        else
          block({
            holderLabel: e.holderLabel,
            expiresAt: e.expiresAt,
            lostToOther: myLeaseId.current !== null,
          });
        return;
      }
      if (e.type !== 'ink.operations' || e.clientId === clientId.current) return;
      let gap = false;
      for (const op of e.operations) {
        if (op.serverSeq <= latestSeqRef.current) continue;
        if (op.serverSeq !== latestSeqRef.current + 1) {
          gap = true;
          break;
        }
        applyOperation(stateRef.current, op);
        latestSeqRef.current = op.serverSeq;
      }
      if (gap) {
        void reloadRef.current();
        return;
      }
      setLatestSeq(latestSeqRef.current);
      bump();
    });
  }, [documentId]);

  const enqueue = useCallback(
    (ops: InkOperation[]) => {
      if (!layerId) return;
      for (const op of ops) {
        applyOperation(stateRef.current, { ...op, layerId } as AppliedOp);
        outbox.current.push(op);
      }
      setSaveState((s) => (s === 'OFFLINE' || s === 'ERROR' ? s : 'LOCAL_ONLY'));
      bump();
      syncCounters();
      persist();
      schedule(FLUSH_MS);
    },

    [layerId, schedule],
  );

  const nextSeq = () => ++clientSeq.current;

  const addStroke = useCallback(
    (style: StrokeStyle, points: InkPoint[]) => {
      if (points.length === 0) return;
      const strokeId = crypto.randomUUID();
      enqueue([
        {
          type: 'STROKE_ADD',
          operationId: crypto.randomUUID(),
          clientSeq: nextSeq(),
          strokeId,
          payload: { style, points, complete: true },
        },
      ]);
      undoStack.current.push({ kind: 'add', strokeId });
      redoStack.current = [];
      syncCounters();
    },
    [enqueue],
  );

  const deleteOps = (ids: string[], type: 'STROKE_DELETE' | 'STROKE_RESTORE'): InkOperation[] =>
    ids.map((strokeId) => ({
      type,
      operationId: crypto.randomUUID(),
      clientSeq: nextSeq(),
      strokeId,
      payload: {},
    }));

  const eraseStrokes = useCallback(
    (ids: string[]) => {
      const live = ids.filter((id) => {
        const s = stateRef.current.strokes.get(id);
        return s && !s.deleted;
      });
      if (!live.length) return;
      enqueue(deleteOps(live, 'STROKE_DELETE'));
      undoStack.current.push({ kind: 'erase', strokeIds: live });
      redoStack.current = [];
      syncCounters();
    },

    [enqueue],
  );

  const undo = useCallback(() => {
    const e = undoStack.current.pop();
    if (!e) return;
    if (e.kind === 'add') enqueue(deleteOps([e.strokeId], 'STROKE_DELETE'));
    else enqueue(deleteOps(e.strokeIds, 'STROKE_RESTORE'));
    redoStack.current.push(e);
    syncCounters();
  }, [enqueue]);

  const redo = useCallback(() => {
    const e = redoStack.current.pop();
    if (!e) return;
    if (e.kind === 'add') enqueue(deleteOps([e.strokeId], 'STROKE_RESTORE'));
    else enqueue(deleteOps(e.strokeIds, 'STROKE_DELETE'));
    undoStack.current.push(e);
    syncCounters();
  }, [enqueue]);

  const takeover = useCallback(async (): Promise<boolean> => {
    const id = docRef.current;
    if (!id || !layerId) return false;
    try {
      const r = await api<AcquireLeaseResponse>('POST', `/ink/${id}/lease`, {
        layerId,
        takeover: true,
      });
      myLeaseId.current = r.lease.leaseId;
      block(null);
      setError(null);
      if (outbox.current.length) schedule(0);
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : '인계받지 못했습니다.');
      return false;
    }
  }, [layerId, schedule]);

  // 화면을 떠나면 내 lease를 놓는다 (다른 기기가 바로 쓸 수 있게). 실패해도 TTL로 소멸한다
  useEffect(() => {
    return () => {
      const id = docRef.current;
      const layer = layerRef.current;
      if (id && layer && myLeaseId.current && outbox.current.length === 0 && !inflight.current)
        void api('POST', `/ink/${id}/lease/release`, { layerId: layer }).catch(() => undefined);
      if (leaseTimer.current !== null) window.clearTimeout(leaseTimer.current);
    };
  }, [documentId]);

  // 탭을 닫아도 아웃박스는 IndexedDB에 남는다. 전송 중이면 한 번 더 시도할 기회를 준다.
  useEffect(() => {
    const h = (ev: BeforeUnloadEvent) => {
      if (inflight.current || outbox.current.length) {
        persist();
        ev.preventDefault();
      }
    };
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, []);

  // 온라인 복귀·실시간 재연결 시 즉시 재전송 (백오프를 기다리지 않는다)
  useEffect(() => {
    const h = () => {
      if (outbox.current.length) schedule(0);
    };
    window.addEventListener('online', h);
    const off = realtime.onState((s) => {
      if (s === 'OPEN') h();
    });
    return () => {
      window.removeEventListener('online', h);
      off();
    };
  }, [schedule]);

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  const strokes = useMemo(
    () => (layerId ? visibleStrokes(stateRef.current, layerId) : visibleStrokes(stateRef.current)),
    [version, layerId],
  );
  const otherStrokes = useMemo(
    () => (layerId ? visibleStrokes(stateRef.current).filter((st) => st.layerId !== layerId) : []),
    [version, layerId],
  );

  return {
    loading,
    ready: !loading && snapshot !== null && loadedKey === `${documentId}:${layerId ?? ''}`,
    error,
    snapshot,
    strokes,
    otherStrokes,
    saveState,
    pendingCount,
    latestSeq,
    restoredPending,
    canUndo: undoLen > 0,
    canRedo: redoLen > 0,
    addStroke,
    eraseStrokes,
    undo,
    redo,
    flush,
    reload,
    leaseBlock,
    takeover,
  };
}
