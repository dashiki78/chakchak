/**
 * 한 문제/단위 수행 상태 전이 (docs/02 §4). DB·네트워크 의존 없는 순수 함수.
 * 상태 축을 하나로 뭉치지 않는다: 단위 상태(status)와 강사 판정(teacher_result)은 별개 필드다(GRADE-02).
 */
export type UnitStatus =
  'READY' | 'SOLVING' | 'SELF_CHECK' | 'REVISING' | 'AWAITING_REVIEW' | 'COMPLETED';

export type SelfResult = 'CORRECT' | 'INCORRECT';
export type TeacherResult = 'PENDING' | 'PASSED' | 'RETRY' | 'DEFERRED';

/** plan_blocks의 정책 열거형 (ADR-001) */
export interface UnitPolicy {
  progression: 'SELF_PROCEED' | 'TEACHER_CHECK';
  wrong: 'ALLOW_REVISE' | 'WAIT_TEACHER';
  teacherCheck: 'NONE' | 'ON_WRONG' | 'ALWAYS';
}

export const DEFAULT_POLICY: UnitPolicy = {
  progression: 'SELF_PROCEED',
  wrong: 'ALLOW_REVISE',
  teacherCheck: 'NONE',
};

export type UnitEvent =
  | { type: 'FIRST_STROKE' }
  | { type: 'COMPLETE_REQUEST' }
  | { type: 'SELF_CHECK'; result: SelfResult }
  | { type: 'TEACHER_REVIEW'; result: Exclude<TeacherResult, 'PENDING'> };

export interface Transition {
  status: UnitStatus;
  /** REVISING으로 갈 때 새 attempt를 만든다 (이전 획·판정 보존) */
  newAttempt: boolean;
  teacherResult?: TeacherResult;
}

export class InvalidTransition extends Error {
  constructor(
    readonly from: UnitStatus,
    readonly event: UnitEvent['type'],
    message: string,
  ) {
    super(message);
    this.name = 'InvalidTransition';
  }
}

/** 학생이 필기를 추가할 수 있는 상태. 채점·확인 대기 중에는 풀이를 잠근다. */
export function isInkWritable(status: UnitStatus): boolean {
  return status === 'READY' || status === 'SOLVING' || status === 'REVISING';
}

/** 손글씨 정답을 볼 수 있는 상태 (GRADE-01: 자가채점 단계부터) */
export function isAnswerVisible(status: UnitStatus): boolean {
  return (
    status === 'SELF_CHECK' ||
    status === 'REVISING' ||
    status === 'AWAITING_REVIEW' ||
    status === 'COMPLETED'
  );
}

export function nextUnitStatus(
  status: UnitStatus,
  policy: UnitPolicy,
  event: UnitEvent,
): Transition {
  const fail = (msg: string) => new InvalidTransition(status, event.type, msg);
  switch (event.type) {
    case 'FIRST_STROKE':
      if (status === 'READY') return { status: 'SOLVING', newAttempt: false };
      if (status === 'SOLVING' || status === 'REVISING') return { status, newAttempt: false };
      throw fail('지금은 필기를 추가할 수 없습니다.');

    case 'COMPLETE_REQUEST':
      if (status === 'READY' || status === 'SOLVING' || status === 'REVISING')
        return { status: 'SELF_CHECK', newAttempt: false };
      if (status === 'SELF_CHECK') return { status, newAttempt: false }; // 중복 클릭
      throw fail('풀이 중일 때만 "다 풀었어요"를 누를 수 있습니다.');

    case 'SELF_CHECK': {
      if (status !== 'SELF_CHECK') throw fail('자가채점 단계가 아닙니다.');
      if (event.result === 'CORRECT') {
        const needsTeacher =
          policy.teacherCheck === 'ALWAYS' || policy.progression === 'TEACHER_CHECK';
        return needsTeacher
          ? { status: 'AWAITING_REVIEW', newAttempt: false }
          : { status: 'COMPLETED', newAttempt: false };
      }
      const waitTeacher =
        policy.wrong === 'WAIT_TEACHER' ||
        policy.teacherCheck === 'ON_WRONG' ||
        policy.teacherCheck === 'ALWAYS';
      return waitTeacher
        ? { status: 'AWAITING_REVIEW', newAttempt: false }
        : { status: 'REVISING', newAttempt: true };
    }

    case 'TEACHER_REVIEW': {
      if (status !== 'AWAITING_REVIEW' && status !== 'COMPLETED' && status !== 'SELF_CHECK')
        throw fail('강사 판정은 확인 대기 또는 채점 단계에서만 할 수 있습니다.');
      if (event.result === 'PASSED')
        return { status: 'COMPLETED', newAttempt: false, teacherResult: 'PASSED' };
      if (event.result === 'RETRY')
        return { status: 'REVISING', newAttempt: true, teacherResult: 'RETRY' };
      // DEFERRED: 다음 시간 이월. 단위는 열린 채 두고 판정만 기록한다.
      return { status, newAttempt: false, teacherResult: 'DEFERRED' };
    }
  }
}
