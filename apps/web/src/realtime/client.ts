import { useEffect, useState } from 'react';
import type { RealtimeClientMessage, RealtimeServerEvent } from '@chakchak/contracts';

export type RealtimeState = 'CONNECTING' | 'OPEN' | 'CLOSED';
type Handler = (e: RealtimeServerEvent) => void;
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type ClientRequest = DistributiveOmit<
  Extract<RealtimeClientMessage, { eventId: string }>,
  'eventId'
>;

const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 15_000;
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * 브라우저 실시간 클라이언트 (06 §4). 쿠키 세션으로 /api/v1/realtime에 연결하고 끊기면 지수 백오프로 재접속한다.
 * 재접속 후에는 살아 있는 구독을 다시 보낸다. 구독 핸들러는 채널별로 등록한다.
 * 연결 자체가 권한을 주지 않으므로 서버가 구독마다 거부할 수 있다(error 이벤트).
 */
class RealtimeClient {
  private ws: WebSocket | null = null;
  private state: RealtimeState = 'CLOSED';
  private retry = RETRY_MIN_MS;
  private timer: number | null = null;
  private wanted = false;
  private readonly subs = new Map<string, Set<Handler>>();
  private readonly pending = new Map<
    string,
    { resolve: (e: RealtimeServerEvent) => void; timer: number }
  >();
  private readonly stateListeners = new Set<(s: RealtimeState) => void>();
  private readonly anyListeners = new Set<Handler>();
  /** 연결이 끊긴 뒤 마지막으로 열린 시각 (상태 표시용) */
  lastOpenAt: number | null = null;

  getState(): RealtimeState {
    return this.state;
  }

  onState(fn: (s: RealtimeState) => void): () => void {
    this.stateListeners.add(fn);
    return () => this.stateListeners.delete(fn);
  }

  /** 모든 이벤트 (디버그·상태 표시) */
  onAny(fn: Handler): () => void {
    this.anyListeners.add(fn);
    return () => this.anyListeners.delete(fn);
  }

  connect(): void {
    this.wanted = true;
    if (this.ws || this.timer !== null) return;
    this.open();
  }

  disconnect(): void {
    this.wanted = false;
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
    this.ws?.close(1000, 'client');
    this.ws = null;
    this.setState('CLOSED');
  }

  /** 권한이 바뀌었을 때(로그인·인/아웃) 새 principal로 다시 연결한다. */
  reconnectNow(): void {
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
    this.ws?.close(4002, 'reauth');
    this.ws = null;
    this.retry = RETRY_MIN_MS;
    if (this.wanted) this.open();
  }

  private setState(s: RealtimeState) {
    if (this.state === s) return;
    this.state = s;
    for (const fn of this.stateListeners) fn(s);
  }

  private open() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/api/v1/realtime`);
    this.ws = ws;
    this.setState('CONNECTING');
    ws.onopen = () => {
      this.retry = RETRY_MIN_MS;
      this.lastOpenAt = Date.now();
      this.setState('OPEN');
      for (const channel of this.subs.keys())
        this.sendRaw({ type: 'subscribe', eventId: crypto.randomUUID(), channel });
    };
    ws.onmessage = (ev) => {
      let e: RealtimeServerEvent;
      try {
        e = JSON.parse(String(ev.data)) as RealtimeServerEvent;
      } catch {
        return;
      }
      if (e.type === 'ping') {
        this.sendRaw({ type: 'pong', at: e.at });
        return;
      }
      for (const fn of this.anyListeners) fn(e);
      if ('eventId' in e && e.eventId && this.pending.has(e.eventId)) {
        const p = this.pending.get(e.eventId)!;
        this.pending.delete(e.eventId);
        window.clearTimeout(p.timer);
        p.resolve(e);
      }
      const channel = channelOf(e);
      if (channel) for (const fn of this.subs.get(channel) ?? []) fn(e);
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.setState('CLOSED');
      for (const [id, p] of this.pending) {
        window.clearTimeout(p.timer);
        p.resolve({
          type: 'error',
          eventId: id,
          code: 'INTERNAL',
          message: '연결이 끊겼습니다.',
          retryable: true,
        });
      }
      this.pending.clear();
      if (!this.wanted) return;
      // 4401(미인증)·4403(출처)은 재시도해도 소용없다. 4001(권한 변경)은 바로 다시 붙는다.
      if (ev.code === 4401 || ev.code === 4403) return;
      const delay = ev.code === 4001 ? 300 : this.retry;
      this.retry = Math.min(this.retry * 2, RETRY_MAX_MS);
      this.timer = window.setTimeout(() => {
        this.timer = null;
        if (this.wanted) this.open();
      }, delay);
    };
    ws.onerror = () => {
      // onclose가 뒤따른다
    };
  }

  private sendRaw(msg: RealtimeClientMessage) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  get connected(): boolean {
    return this.state === 'OPEN';
  }

  /** 채널 구독. 연결이 없으면 열릴 때 보낸다. 해제 함수를 돌려준다. */
  subscribe(channel: string, handler: Handler): () => void {
    let set = this.subs.get(channel);
    const first = !set;
    if (!set) {
      set = new Set();
      this.subs.set(channel, set);
    }
    set.add(handler);
    this.connect();
    if (first && this.connected)
      this.sendRaw({ type: 'subscribe', eventId: crypto.randomUUID(), channel });
    return () => {
      const s = this.subs.get(channel);
      if (!s) return;
      s.delete(handler);
      if (s.size === 0) {
        this.subs.delete(channel);
        this.sendRaw({ type: 'unsubscribe', eventId: crypto.randomUUID(), channel });
      }
    };
  }

  /** eventId가 있는 요청을 보내고 응답(ack/subscribed/error)을 기다린다. 연결이 없으면 즉시 실패. */
  request(msg: ClientRequest): Promise<RealtimeServerEvent> {
    if (!this.connected) {
      return Promise.resolve({
        type: 'error',
        eventId: null,
        code: 'INTERNAL',
        message: '실시간 연결이 없습니다.',
        retryable: true,
      });
    }
    const eventId = crypto.randomUUID();
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        this.pending.delete(eventId);
        resolve({
          type: 'error',
          eventId,
          code: 'INTERNAL',
          message: '응답이 없습니다.',
          retryable: true,
        });
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(eventId, { resolve, timer });
      this.sendRaw({ ...msg, eventId } as RealtimeClientMessage);
    });
  }
}

function channelOf(e: RealtimeServerEvent): string | null {
  switch (e.type) {
    case 'subscribed':
      // 재접속 뒤 다시 구독되면 핸들러가 cursor로 놓친 것을 따라잡을 수 있게 전달한다 (SYNC-02/04)
      return e.channel;
    case 'ink.operations':
    case 'ink.lease_changed':
      return `ink:${e.documentId}`;
    case 'session.focus_changed':
      return `session:${e.sessionId}`;
    case 'activity.changed':
      return e.sessionId ? `session:${e.sessionId}` : null;
    case 'presence.changed':
      return e.sessionId ? `session:${e.sessionId}` : null;
    case 'help.changed':
      return `session:${e.sessionId}`;
    case 'device.assignment_changed':
      return `device:${e.deviceId}`;
    default:
      return null;
  }
}

export const realtime = new RealtimeClient();

/** activity.changed는 session 채널과 student 채널 양쪽으로 오므로 student 채널 핸들러에도 전달한다. */
realtime.onAny((e) => {
  if (
    e.type === 'activity.changed' ||
    e.type === 'help.changed' ||
    e.type === 'activity.return_requested'
  )
    realtimeDispatchStudent(e);
});
const studentHandlers = new Map<string, Set<Handler>>();
function realtimeDispatchStudent(
  e: Extract<
    RealtimeServerEvent,
    { type: 'activity.changed' | 'help.changed' | 'activity.return_requested' }
  >,
) {
  for (const fn of studentHandlers.get(`student:${e.studentId}`) ?? []) fn(e);
}

/** 채널 구독 훅. channel이 null이면 구독하지 않는다. handler는 최신 것을 쓴다. */
export function useRealtimeChannel(channel: string | null, handler: Handler): void {
  const ref = { current: handler };
  ref.current = handler;
  useEffect(() => {
    if (!channel) return;
    const h: Handler = (e) => ref.current(e);
    const off = realtime.subscribe(channel, h);
    let offStudent: (() => void) | null = null;
    if (channel.startsWith('student:')) {
      let set = studentHandlers.get(channel);
      if (!set) {
        set = new Set();
        studentHandlers.set(channel, set);
      }
      set.add(h);
      offStudent = () => {
        studentHandlers.get(channel)?.delete(h);
      };
    }
    return () => {
      off();
      offStudent?.();
    };
    // ref는 매 렌더 갱신되므로 channel만 의존
  }, [channel]);
}

export function useRealtimeState(): RealtimeState {
  const [s, setS] = useState<RealtimeState>(realtime.getState());
  useEffect(() => realtime.onState(setS), []);
  return s;
}
