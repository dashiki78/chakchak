import { z } from 'zod';
import type { ErrorCode } from './errors.js';
import { InkOperation, MAX_OPS_PER_REQUEST, type ServerInkOperation } from './ink.js';

/**
 * 실시간 계약 (06 §4). 경로 /api/v1/realtime. 연결 인증은 쿠키 세션, 구독·명령마다 대상 권한을 다시 검사한다.
 * 채널: session:<sessionId>(교사·원장), student:<studentId>(해당 학생·담당), ink:<documentId>(읽기 권한자), device:<deviceId>(그 기기·교사).
 */
export const REALTIME_SCHEMA_VERSION = 1;

export const RealtimeClientMessage = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('subscribe'),
    eventId: z.uuid(),
    channel: z.string().min(3).max(120),
  }),
  z.object({
    type: z.literal('unsubscribe'),
    eventId: z.uuid(),
    channel: z.string().min(3).max(120),
  }),
  z.object({
    type: z.literal('ink.operations'),
    eventId: z.uuid(),
    documentId: z.uuid(),
    layerId: z.uuid(),
    clientId: z.uuid(),
    operations: z.array(InkOperation).min(1).max(MAX_OPS_PER_REQUEST),
  }),
  z.object({ type: z.literal('pong'), at: z.number().optional() }),
]);
export type RealtimeClientMessage = z.infer<typeof RealtimeClientMessage>;

export type ActivityChangeReason =
  'stroke' | 'unit' | 'block' | 'plan' | 'assignment' | 'video' | 'session';

export type RealtimeServerEvent =
  | { type: 'hello'; principalKind: 'MEMBER' | 'STUDENT' | 'DEVICE'; serverTime: string }
  | { type: 'subscribed'; eventId: string; channel: string; cursor: number | null }
  | { type: 'unsubscribed'; eventId: string; channel: string }
  | {
      type: 'ink.ack';
      eventId: string;
      documentId: string;
      accepted: string[];
      duplicates: string[];
      serverSeq: number;
      committedAt: string;
    }
  | {
      type: 'error';
      eventId: string | null;
      code: ErrorCode;
      message: string;
      retryable: boolean;
    }
  | {
      type: 'ink.operations';
      documentId: string;
      layerId: string;
      /** 보낸 기기의 clientId. 자기 것은 무시한다 */
      clientId: string;
      operations: ServerInkOperation[];
      serverSeq: number;
    }
  | {
      type: 'activity.changed';
      sessionId: string;
      studentId: string;
      reason: ActivityChangeReason;
      at: string;
    }
  | {
      type: 'presence.changed';
      sessionId: string | null;
      studentId: string | null;
      deviceId: string;
      online: boolean;
      at: string;
    }
  | {
      type: 'help.changed';
      sessionId: string;
      studentId: string;
      helpRequestId: string | null;
      /** request·acknowledge·service·resolve·cancel·intervention */
      reason: string;
      at: string;
    }
  | { type: 'device.assignment_changed'; deviceId: string; at: string }
  | { type: 'ping'; at: number };

/** 교사 라이브 화면 (03 §8) */
export interface LiveDeviceDto {
  deviceId: string;
  deviceName: string;
  /** 실시간 연결 또는 최근 60초 접속 */
  online: boolean;
  lastSeenAt: string | null;
}
