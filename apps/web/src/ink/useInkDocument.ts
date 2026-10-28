import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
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
import { clearOutbox, loadOutbox, saveOutbox } from './outbox';

const FLUSH_MS = 250;
const MAX_OPS_PER_FLUSH = 100;

type UndoEntry = { kind: 'add'; strokeId: string } | { kind: 'erase'; strokeIds: string[] };

export interface InkDocumentHandle {
  loading: boolean;
  error: string | null;
  snapshot: InkSnapshotResponse | null;
  strokes: Stroke[];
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
      const ack = await api<InkOperationsAck>('POST', `/ink/${id}/operations`, {
        layerId,
        clientId: clientId.current,
        operations: batch,
      });
      inflight.current = null;
      retryDelay.current = 1000;
      setLatestSeq(ack.serverSeq);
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
      setLatestSeq(snap.latestSeq);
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
    setSnapshot(null);
    setSaveState('SERVER_SAVED');
    setLatestSeq(0);
    syncCounters();
    bump();
    void reload();
  }, [reload, documentId]);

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

  // 온라인 복귀 시 즉시 재전송
  useEffect(() => {
    const h = () => {
      if (outbox.current.length) schedule(0);
    };
    window.addEventListener('online', h);
    return () => window.removeEventListener('online', h);
  }, [schedule]);

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  const strokes = useMemo(() => visibleStrokes(stateRef.current), [version]);

  return {
    loading,
    error,
    snapshot,
    strokes,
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
  };
}
