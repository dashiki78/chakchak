import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { RealtimeServerEvent } from '@chakchak/contracts';
import { Client, testApp } from '../helpers/app.js';
import { migratorClient, purgeAcademies } from '../helpers/db.js';
import { createAcademyFixture, type AcademyFixture } from '../helpers/fixtures.js';
import {
  createSessionFixture,
  createTextbook,
  loginTeacher,
  publishedBlock,
  strokeOps,
  studentClient,
} from '../helpers/content.js';
import { assignBlockVersion } from '../../src/db/assign.js';

/** 테스트용 WS 클라이언트: 받은 이벤트를 큐에 쌓고 type으로 기다린다. */
class Sock {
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

describe('실시간: 인증·구독 권한·획 방송·catch-up·활동 변경·권한 철회 (SYNC-01/03, AUTH-01/02/03)', () => {
  const admin = migratorClient();
  const A = '0a000000-0000-4000-8000-00000000a801';
  const B = '0b000000-0000-4000-8000-00000000b801';
  let app: FastifyInstance;
  let fa: AcademyFixture;
  let ta: Client;
  let tb: Client;
  let s0: Client;
  let s1: Client;
  let url: string;
  let sessionId: string;
  let docId: string;
  let layerId: string;
  let unitExecId: string;
  let deviceId: string;
  const open = async (cookie: string) => {
    const ws = new WebSocket(url, { headers: { cookie, origin: 'http://localhost:5173' } });
    const sock = new Sock(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
      ws.once('close', () => resolve());
    });
    return sock;
  };

  beforeAll(async () => {
    await purgeAcademies(admin, [A, B]);
    fa = await createAcademyFixture(admin, { academyId: A, name: '학원A', slug: 'a-rt' });
    const fb = await createAcademyFixture(admin, { academyId: B, name: '학원B', slug: 'b-rt' });
    app = await testApp();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    url = `ws://127.0.0.1:${port}/api/v1/realtime`;
    ta = new Client(app);
    tb = new Client(app);
    await loginTeacher(ta, fa);
    await loginTeacher(tb, fb);
    const t = await createTextbook(ta);
    const bv = (await publishedBlock(ta, t.versionId, '실시간 문제')).id;
    const sf = await createSessionFixture(admin, {
      academyId: A,
      teacherMembershipId: fa.teacher.membershipId,
      studentIds: fa.students.map((s) => s.id),
    });
    sessionId = sf.sessionId;
    const assigned = await assignBlockVersion(admin, {
      academyId: A,
      sessionId,
      studentId: fa.students[0]!.id,
      blockVersionId: bv,
      policy: { teacherCheck: 'ALWAYS' },
    });
    unitExecId = assigned.unitExecutionIds[0]!;
    s0 = await studentClient(app, admin, fa, 0);
    s1 = await studentClient(app, admin, fa, 1);
    await admin.query(
      `UPDATE device_assignments SET session_id = $2 WHERE student_id = $1 AND released_at IS NULL`,
      [fa.students[0]!.id, sessionId],
    );
    const dev = await admin.query<{ device_id: string }>(
      `SELECT device_id FROM device_assignments WHERE student_id = $1 AND released_at IS NULL`,
      [fa.students[0]!.id],
    );
    deviceId = dev.rows[0]!.device_id;
    const act = (await s0.call('GET', '/api/v1/me/current-activity')).json();
    docId = act.activity.unit.attempt.inkDocumentId;
    layerId = act.activity.unit.attempt.layerId;
  });
  afterAll(async () => {
    await app.close();
    await purgeAcademies(admin, [A, B]);
    await admin.end();
  });

  it('미인증 연결은 4401로 닫히고, 인증 연결은 hello를 받는다', async () => {
    const anon = await open('');
    const c = await anon.closed;
    expect(c.code).toBe(4401);
    const t = await open(ta.cookieHeader());
    const hello = await t.waitType('hello');
    expect(hello).toMatchObject({ type: 'hello', principalKind: 'MEMBER' });
    t.close();
  });

  it('구독 권한: 담당 교사만 session, 본인만 student·ink, 타 학원·타 학생은 NOT_FOUND (AUTH-01/02)', async () => {
    const t = await open(ta.cookieHeader());
    const tB = await open(tb.cookieHeader());
    const st0 = await open(s0.cookieHeader());
    const st1 = await open(s1.cookieHeader());
    await Promise.all([
      t.waitType('hello'),
      tB.waitType('hello'),
      st0.waitType('hello'),
      st1.waitType('hello'),
    ]);
    expect(await t.request({ type: 'subscribe', channel: `session:${sessionId}` })).toMatchObject({
      type: 'subscribed',
    });
    expect(await tB.request({ type: 'subscribe', channel: `session:${sessionId}` })).toMatchObject({
      type: 'error',
      code: 'NOT_FOUND',
    });
    expect(await st0.request({ type: 'subscribe', channel: `session:${sessionId}` })).toMatchObject(
      { type: 'error', code: 'NOT_FOUND' },
    );
    expect(await st0.request({ type: 'subscribe', channel: `ink:${docId}` })).toMatchObject({
      type: 'subscribed',
      cursor: 0,
    });
    expect(await st1.request({ type: 'subscribe', channel: `ink:${docId}` })).toMatchObject({
      type: 'error',
      code: 'NOT_FOUND',
    });
    expect(await tB.request({ type: 'subscribe', channel: `ink:${docId}` })).toMatchObject({
      type: 'error',
      code: 'NOT_FOUND',
    });
    expect(await t.request({ type: 'subscribe', channel: `ink:${docId}` })).toMatchObject({
      type: 'subscribed',
    });
    expect(
      await st0.request({ type: 'subscribe', channel: `student:${fa.students[0]!.id}` }),
    ).toMatchObject({ type: 'subscribed' });
    expect(
      await st1.request({ type: 'subscribe', channel: `student:${fa.students[0]!.id}` }),
    ).toMatchObject({ type: 'error', code: 'NOT_FOUND' });
    expect(await st0.request({ type: 'subscribe', channel: 'bogus' })).toMatchObject({
      type: 'error',
      code: 'VALIDATION_FAILED',
    });
    for (const s of [t, tB, st0, st1]) s.close();
  });

  it('SYNC-01: 학생이 WS로 보낸 획이 ACK되고 교사 구독자에게 방송된다. 자기 자신에게는 다시 오지 않는다', async () => {
    const t = await open(ta.cookieHeader());
    const st0 = await open(s0.cookieHeader());
    await Promise.all([t.waitType('hello'), st0.waitType('hello')]);
    await t.request({ type: 'subscribe', channel: `session:${sessionId}` });
    await t.request({ type: 'subscribe', channel: `ink:${docId}` });
    await st0.request({ type: 'subscribe', channel: `ink:${docId}` });
    const clientId = randomUUID();
    const ops = strokeOps(1);
    const ack = await st0.request({
      type: 'ink.operations',
      documentId: docId,
      layerId,
      clientId,
      operations: ops,
    });
    expect(ack).toMatchObject({
      type: 'ink.ack',
      documentId: docId,
      serverSeq: 1,
      accepted: [ops[0]!.operationId],
    });
    const got = (await t.waitType('ink.operations')) as Extract<
      RealtimeServerEvent,
      { type: 'ink.operations' }
    >;
    expect(got.clientId).toBe(clientId);
    expect(got.operations).toHaveLength(1);
    expect(got.operations[0]).toMatchObject({
      operationId: ops[0]!.operationId,
      serverSeq: 1,
      layerId,
    });
    // 첫 획이므로 활동 변경(READY→SOLVING)도 수업 채널로
    const changed = await t.wait((e) => e.type === 'activity.changed');
    expect(changed).toMatchObject({
      type: 'activity.changed',
      sessionId,
      studentId: fa.students[0]!.id,
      reason: 'unit',
    });
    await st0.none((e) => e.type === 'ink.operations');
    // 중복 재전송은 duplicates로 돌아오고 방송되지 않는다 (SYNC-03)
    const again = await st0.request({
      type: 'ink.operations',
      documentId: docId,
      layerId,
      clientId,
      operations: ops,
    });
    expect(again).toMatchObject({
      type: 'ink.ack',
      accepted: [],
      duplicates: [ops[0]!.operationId],
      serverSeq: 1,
    });
    await t.none((e) => e.type === 'ink.operations');
    // 타 학생 문서에 쓰기 → NOT_FOUND
    const other = (await s1.call('GET', '/api/v1/me/current-activity')).json();
    expect(other.activity).toBeNull();
    const bad = await st0.request({
      type: 'ink.operations',
      documentId: randomUUID(),
      layerId,
      clientId,
      operations: strokeOps(1, 2),
    });
    expect(bad).toMatchObject({ type: 'error', code: 'NOT_FOUND' });
    t.close();
    st0.close();
  });

  it('HTTP로 보낸 획도 같은 채널로 방송되고, snapshot afterSeq로 catch-up한다', async () => {
    const t = await open(ta.cookieHeader());
    await t.waitType('hello');
    await t.request({ type: 'subscribe', channel: `ink:${docId}` });
    const clientId = randomUUID();
    const r = await s0.call('POST', `/api/v1/ink/${docId}/operations`, {
      layerId,
      clientId,
      operations: strokeOps(2, 10),
    });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().serverSeq).toBe(3);
    const got = (await t.waitType('ink.operations')) as Extract<
      RealtimeServerEvent,
      { type: 'ink.operations' }
    >;
    expect(got.operations.map((o) => o.serverSeq)).toEqual([2, 3]);
    expect(got.clientId).toBe(clientId);
    const snap = await ta.call('GET', `/api/v1/ink/${docId}/snapshot?afterSeq=1`);
    expect(snap.json().operations.map((o: { serverSeq: number }) => o.serverSeq)).toEqual([2, 3]);
    expect(snap.json().latestSeq).toBe(3);
    t.close();
  });

  it('활동 변경: 자가채점 → 교사·학생 채널 모두 알림, 강사 통과 → 학생 채널 알림. 라이브 DTO에 확인 대기 표시', async () => {
    const t = await open(ta.cookieHeader());
    const st0 = await open(s0.cookieHeader());
    await Promise.all([t.waitType('hello'), st0.waitType('hello')]);
    await t.request({ type: 'subscribe', channel: `session:${sessionId}` });
    await st0.request({ type: 'subscribe', channel: `student:${fa.students[0]!.id}` });
    const unit = (await s0.call('GET', `/api/v1/units/${unitExecId}`)).json().unit;
    const done = await s0.call(
      'POST',
      `/api/v1/units/${unitExecId}/complete`,
      { expectedRevision: unit.revision, inkLatestSeq: 3 },
      { 'idempotency-key': randomUUID() },
    );
    expect(done.statusCode, done.body).toBe(200);
    expect(await t.waitType('activity.changed')).toMatchObject({ reason: 'unit' });
    expect(await st0.waitType('activity.changed')).toMatchObject({ reason: 'unit' });
    const check = await s0.call(
      'POST',
      `/api/v1/units/${unitExecId}/self-check`,
      { expectedRevision: done.json().unit.revision, result: 'CORRECT' },
      { 'idempotency-key': randomUUID() },
    );
    expect(check.json().unit.status).toBe('AWAITING_REVIEW');
    await t.waitType('activity.changed');
    await st0.waitType('activity.changed');
    const live = await ta.call('GET', `/api/v1/sessions/${sessionId}/live`);
    expect(live.statusCode, live.body).toBe(200);
    const me = live
      .json()
      .students.find((x: { studentId: string }) => x.studentId === fa.students[0]!.id);
    expect(me.awaitingReview).toBe(true);
    expect(me.device).toMatchObject({ deviceId, online: true });
    expect(me.activity.unit.status).toBe('AWAITING_REVIEW');
    expect((await tb.call('GET', `/api/v1/sessions/${sessionId}/live`)).statusCode).toBe(404);
    const review = await ta.call(
      'POST',
      `/api/v1/units/${unitExecId}/review`,
      { expectedRevision: check.json().unit.revision, result: 'PASSED' },
      { 'idempotency-key': randomUUID() },
    );
    expect(review.statusCode, review.body).toBe(200);
    expect(await st0.waitType('activity.changed')).toMatchObject({
      reason: 'unit',
      studentId: fa.students[0]!.id,
    });
    expect(await t.waitType('activity.changed')).toMatchObject({ reason: 'unit' });
    t.close();
    st0.close();
  });

  it('AUTH-03: 강사가 아웃하면 그 기기의 연결이 4001로 닫히고 수업 채널에 할당 변경이 방송된다', async () => {
    const t = await open(ta.cookieHeader());
    const st0 = await open(s0.cookieHeader());
    await Promise.all([t.waitType('hello'), st0.waitType('hello')]);
    await t.request({ type: 'subscribe', channel: `session:${sessionId}` });
    await st0.request({ type: 'subscribe', channel: `device:${deviceId}` });
    const r = await ta.call('POST', `/api/v1/devices/${deviceId}/release`, undefined, {
      'idempotency-key': randomUUID(),
    });
    expect(r.statusCode, r.body).toBe(200);
    expect(await st0.waitType('device.assignment_changed')).toMatchObject({ deviceId });
    const closed = await st0.closed;
    expect(closed.code).toBe(4001);
    expect(await t.waitType('activity.changed')).toMatchObject({
      reason: 'assignment',
      studentId: fa.students[0]!.id,
    });
    // 해제된 기기 쿠키로 다시 연결하면 DEVICE principal: 학생 채널 구독 불가
    const again = await open(s0.cookieHeader());
    expect(await again.waitType('hello')).toMatchObject({ principalKind: 'DEVICE' });
    expect(await again.request({ type: 'subscribe', channel: `ink:${docId}` })).toMatchObject({
      type: 'error',
      code: 'NOT_FOUND',
    });
    expect(await again.request({ type: 'subscribe', channel: `device:${deviceId}` })).toMatchObject(
      { type: 'subscribed' },
    );
    again.close();
    t.close();
  });
});
