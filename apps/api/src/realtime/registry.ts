import type { WebSocket } from 'ws';
import type {
  ActivityChangeReason,
  InkOperationsRequest,
  RealtimeServerEvent,
} from '@chakchak/contracts';
import type { Principal } from '../auth/principal.js';
import type { ApplyResult } from '../ink/apply.js';
import type { LeaseRow } from '../ink/lease.js';

export interface Conn {
  id: string;
  socket: WebSocket;
  principal: Principal;
  channels: Set<string>;
  /** 마지막 pong 수신 시각 */
  lastPongAt: number;
}

/**
 * 단일 프로세스 인메모리 연결 레지스트리 (04 §7). 채널별 fan-out과 권한 철회 시 연결 종료를 담당한다.
 * 다중 프로세스는 범위 밖이다.
 */
export class RealtimeRegistry {
  private readonly conns = new Set<Conn>();
  /** 강사별 PC 선택 학생 (03 §8 선택 공유). 키 `${sessionId}:${membershipId}`. 서버 메모리, 재시작 시 사라진다. */
  private readonly focus = new Map<string, { studentId: string | null; at: string }>();

  add(conn: Conn): void {
    this.conns.add(conn);
  }

  remove(conn: Conn): void {
    this.conns.delete(conn);
  }

  size(): number {
    return this.conns.size;
  }

  /** 채널 구독자에게 보낸다. except가 있으면 그 연결은 제외한다. */
  publish(channel: string, event: RealtimeServerEvent, except?: Conn | null): number {
    const data = JSON.stringify(event);
    let n = 0;
    for (const c of this.conns) {
      if (c === except || !c.channels.has(channel)) continue;
      if (c.socket.readyState !== c.socket.OPEN) continue;
      try {
        c.socket.send(data);
        n += 1;
      } catch {
        // 보내지 못한 연결은 close 이벤트에서 정리된다
      }
    }
    return n;
  }

  /** 수행·활동이 바뀌었음을 수업 채널과 학생 채널에 알린다 (DB 커밋 뒤에 호출). */
  notifyActivity(e: {
    sessionId: string | null;
    studentId: string;
    reason: ActivityChangeReason;
  }): void {
    const event: RealtimeServerEvent = {
      type: 'activity.changed',
      sessionId: e.sessionId ?? '',
      studentId: e.studentId,
      reason: e.reason,
      at: new Date().toISOString(),
    };
    if (e.sessionId) this.publish(`session:${e.sessionId}`, event);
    this.publish(`student:${e.studentId}`, event);
  }

  /** 복귀 명령 (02 §7). 학생 채널로 보내고 수업 채널에도 활동 변경으로 알린다. */
  notifyReturn(e: {
    sessionId: string;
    studentId: string;
    assignmentId: string;
    commandId: string;
  }): void {
    const event: RealtimeServerEvent = {
      type: 'activity.return_requested',
      sessionId: e.sessionId,
      studentId: e.studentId,
      assignmentId: e.assignmentId,
      commandId: e.commandId,
      at: new Date().toISOString(),
    };
    this.publish(`student:${e.studentId}`, event);
    this.notifyActivity({ sessionId: e.sessionId, studentId: e.studentId, reason: 'return' });
  }

  /** 도움 요청·지도 구간이 바뀌었음을 알린다 (DB 커밋 뒤). */
  notifyHelp(e: {
    sessionId: string;
    studentId: string;
    helpRequestId: string | null;
    reason: string;
  }): void {
    const event: RealtimeServerEvent = {
      type: 'help.changed',
      sessionId: e.sessionId,
      studentId: e.studentId,
      helpRequestId: e.helpRequestId,
      reason: e.reason,
      at: new Date().toISOString(),
    };
    this.publish(`session:${e.sessionId}`, event);
    this.publish(`student:${e.studentId}`, event);
  }

  /** 레이어 작성 lease의 보유자가 바뀌었다 (INK-06). 문서 구독자 모두에게 — 이전 보유 기기가 읽기 전용으로 바뀌어야 한다. */
  publishLease(documentId: string, row: LeaseRow): void {
    this.publish(`ink:${documentId}`, {
      type: 'ink.lease_changed',
      documentId,
      layerId: row.layer_id,
      leaseId: row.id,
      holderLabel: row.holder_label,
      expiresAt: row.expires_at.toISOString(),
      at: new Date().toISOString(),
    });
  }

  /** 강사 PC의 선택 학생을 기록하고 수업 채널에 알린다. 태블릿은 같은 강사의 선택만 따른다. */
  setFocus(
    sessionId: string,
    membershipId: string,
    studentId: string | null,
  ): { studentId: string | null; at: string } {
    const v = { studentId, at: new Date().toISOString() };
    this.focus.set(`${sessionId}:${membershipId}`, v);
    this.publish(`session:${sessionId}`, {
      type: 'session.focus_changed',
      sessionId,
      membershipId,
      studentId,
      at: v.at,
    });
    return v;
  }

  getFocus(
    sessionId: string,
    membershipId: string,
  ): { studentId: string | null; at: string } | null {
    return this.focus.get(`${sessionId}:${membershipId}`) ?? null;
  }

  /**
   * ink op 커밋 뒤: 문서 구독자에게 방송하고, 첫 획이면 활동 변경도 알린다.
   * 보낸 연결에도 그대로 보낸다. 같은 브라우저 안의 다른 캔버스(라이브 카드 등)가 받아야 하고,
   * 보낸 캔버스 자신은 clientId로 자기 op를 무시한다 (HTTP 경로와 같은 규칙).
   */
  afterInkCommit(
    p: Principal,
    documentId: string,
    body: InkOperationsRequest,
    result: ApplyResult,
    sender: Conn | null,
  ): void {
    void sender;
    if (result.broadcast.length) {
      this.publish(`ink:${documentId}`, {
        type: 'ink.operations',
        documentId,
        layerId: body.layerId,
        clientId: body.clientId,
        operations: result.broadcast,
        serverSeq: result.ack.serverSeq,
      });
    }
    if (result.leaseChanged) this.publishLease(documentId, result.lease);
    if (result.ctx) {
      // 작성 중 획도 카드에 반영되도록 매 묶음마다 알리되, 상태 전이는 reason으로 구분한다
      this.notifyActivity({
        sessionId: result.ctx.session_id,
        studentId: result.ctx.student_id,
        reason: result.startedUnit ? 'unit' : 'stroke',
      });
    }
    void p;
  }

  /** 기기 할당이 바뀌면 그 기기의 연결을 끊는다. 클라이언트는 재접속해 새 principal로 다시 구독한다 (AUTH-03). */
  dropDevice(deviceId: string, reason = 'reauth'): number {
    let n = 0;
    for (const c of this.conns) {
      const pr = c.principal;
      if (pr.kind === 'MEMBER' || pr.deviceId !== deviceId) continue;
      this.publish(`device:${deviceId}`, {
        type: 'device.assignment_changed',
        deviceId,
        at: new Date().toISOString(),
      });
      try {
        c.socket.close(4001, reason);
      } catch {
        // 이미 닫힘
      }
      n += 1;
    }
    return n;
  }

  /** 세션이 철회되면(로그아웃 등) 그 세션의 연결을 끊는다. */
  dropMemberSession(sessionId: string): number {
    let n = 0;
    for (const c of this.conns) {
      if (c.principal.kind !== 'MEMBER' || c.principal.sessionId !== sessionId) continue;
      try {
        c.socket.close(4001, 'session-revoked');
      } catch {
        // 이미 닫힘
      }
      n += 1;
    }
    return n;
  }

  dropDeviceSession(deviceSessionId: string): number {
    let n = 0;
    for (const c of this.conns) {
      if (c.principal.kind === 'MEMBER' || c.principal.deviceSessionId !== deviceSessionId)
        continue;
      try {
        c.socket.close(4001, 'session-revoked');
      } catch {
        // 이미 닫힘
      }
      n += 1;
    }
    return n;
  }

  /** 학생 기기가 실시간으로 연결돼 있는지 (presence). */
  isDeviceConnected(deviceId: string): boolean {
    for (const c of this.conns)
      if (
        c.principal.kind !== 'MEMBER' &&
        c.principal.deviceId === deviceId &&
        c.socket.readyState === c.socket.OPEN
      )
        return true;
    return false;
  }

  closeAll(): void {
    for (const c of this.conns) {
      try {
        c.socket.close(1001, 'server-shutdown');
      } catch {
        // ignore
      }
    }
    this.conns.clear();
  }
}
