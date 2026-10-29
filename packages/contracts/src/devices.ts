import { z } from 'zod';
import type { UnitExecutionStatus } from './learn.js';

/** 기기 계정 (ADR-006). 태블릿이 로그인하는 계정이며 학생 계정이 아니다. */
export const CreateDeviceRequest = z.object({
  name: z.string().trim().min(1).max(40),
  loginId: z
    .string()
    .trim()
    .min(2)
    .max(64)
    .regex(/^[a-zA-Z0-9._-]+$/, '아이디는 영문·숫자·._- 만 쓸 수 있습니다.'),
  password: z.string().min(4).max(128),
});
export type CreateDeviceRequest = z.infer<typeof CreateDeviceRequest>;

export const UpdateDeviceRequest = z.object({
  name: z.string().trim().min(1).max(40).optional(),
  password: z.string().min(4).max(128).optional(),
  status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
});
export type UpdateDeviceRequest = z.infer<typeof UpdateDeviceRequest>;

/** 학생 인(할당). 수업은 생략하면 학생의 오늘(종료되지 않은 최근) 수업으로 기록한다. */
export const AssignDeviceRequest = z.object({
  studentId: z.uuid(),
  sessionId: z.uuid().optional(),
});
export type AssignDeviceRequest = z.infer<typeof AssignDeviceRequest>;

export interface DeviceAssignmentDto {
  id: string;
  studentId: string;
  studentName: string;
  sessionId: string | null;
  assignedAt: string;
  /** 학생의 현재 활동 요약 (없으면 null) */
  activity: {
    blockTitle: string;
    blockKind: string;
    /** 문제 블록이면 단위 라벨, 개념·영상 블록이면 null */
    unitLabel: string | null;
    /** 문제 블록이면 단위 상태, 아니면 블록 수행 상태 */
    status: UnitExecutionStatus | string;
    position: { index: number; total: number };
  } | null;
  /** 오늘 배정 블록 수와 완료 수 */
  progress: { total: number; completed: number };
}

export interface DeviceDto {
  id: string;
  name: string;
  loginId: string;
  status: 'ACTIVE' | 'INACTIVE';
  lastSeenAt: string | null;
  /** 최근 60초 안에 서버에 접속했는지 */
  online: boolean;
  assignment: DeviceAssignmentDto | null;
}

export interface StudentListItemDto {
  id: string;
  displayName: string;
  grade: string | null;
  /** 현재 할당된 기기 이름 (없으면 null) */
  assignedDeviceName: string | null;
  /** 오늘(종료되지 않은 최근) 수업에 참여 예정인지 */
  inTodaySession: boolean;
}
