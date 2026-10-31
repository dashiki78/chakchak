import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { expect } from 'vitest';
import type { RealtimeServerEvent } from '@chakchak/contracts';

/** 테스트용 WS 클라이언트: 받은 이벤트를 큐에 쌓고 조건으로 기다린다. */
export class Sock {
  private queue: RealtimeServerEvent[] = [];
  private waiters: {
    pred: (e: RealtimeServerEvent) => boolean;
    resolve: (e: RealtimeServerEvent) => void;
  }[] = [];
  closed: Promise<{ code: number; reason: string }>;
  constructor(readonly ws: WebSocket) {
    this.closed = new Promise((r) =>
      ws.on('close', (code, reason) => r({ code, reason: reason.toString() })),
    );
    ws.on('message', (data) => {
      const e = JSON.parse(data.toString()) as RealtimeServerEvent;
      const i = this.waiters.findIndex((w) => w.pred(e));
      if (i >= 0) this.waiters.splice(i, 1)[0]!.resolve(e);
      else this.queue.push(e);
    });
  }
  send(msg: Record<string, unknown>) {
    this.ws.send(JSON.stringify(msg));
  }
  /** 조건에 맞는 첫 이벤트. 이미 큐에 있으면 즉시. */
  wait(pred: (e: RealtimeServerEvent) => boolean, ms = 3000): Promise<RealtimeServerEvent> {
    const i = this.queue.findIndex(pred);
    if (i >= 0) return Promise.resolve(this.queue.splice(i, 1)[0]!);
    return new Promise((resolve, reject) => {
      const w = { pred, resolve };
      this.waiters.push(w);
      setTimeout(() => {
        const k = this.waiters.indexOf(w);
        if (k >= 0) {
          this.waiters.splice(k, 1);
          reject(new Error(`이벤트를 ${ms}ms 안에 받지 못했습니다`));
        }
      }, ms);
    });
  }
  waitType(type: RealtimeServerEvent['type'], ms?: number) {
    return this.wait((e) => e.type === type, ms);
  }
  /** 일정 시간 동안 조건에 맞는 이벤트가 오지 않아야 한다. */
  async none(pred: (e: RealtimeServerEvent) => boolean, ms = 300): Promise<void> {
    await new Promise((r) => setTimeout(r, ms));
    expect(this.queue.filter(pred)).toEqual([]);
  }
  async request(msg: Record<string, unknown>) {
    const eventId = randomUUID();
    this.send({ ...msg, eventId });
    return this.wait((e) => 'eventId' in e && e.eventId === eventId);
  }
  close() {
    this.ws.close();
  }
}

/** 쿠키로 인증된 WS 연결을 열고 open(또는 close)까지 기다린다. */
export async function openSock(url: string, cookie: string): Promise<Sock> {
  const ws = new WebSocket(url, { headers: { cookie, origin: 'http://localhost:5173' } });
  const sock = new Sock(ws);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
    ws.once('close', () => resolve());
  });
  return sock;
}
