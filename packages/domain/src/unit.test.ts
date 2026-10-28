import { describe, expect, it } from 'vitest';
import {
  DEFAULT_POLICY,
  InvalidTransition,
  isAnswerVisible,
  isInkWritable,
  nextUnitStatus,
  type UnitPolicy,
} from './unit.js';

describe('02 §4 한 문제 수행 전이', () => {
  it('READY → SOLVING → SELF_CHECK → (맞음, 기본 정책) COMPLETED', () => {
    expect(nextUnitStatus('READY', DEFAULT_POLICY, { type: 'FIRST_STROKE' }).status).toBe(
      'SOLVING',
    );
    expect(nextUnitStatus('SOLVING', DEFAULT_POLICY, { type: 'COMPLETE_REQUEST' }).status).toBe(
      'SELF_CHECK',
    );
    expect(
      nextUnitStatus('SELF_CHECK', DEFAULT_POLICY, { type: 'SELF_CHECK', result: 'CORRECT' }),
    ).toEqual({ status: 'COMPLETED', newAttempt: false });
  });

  it('틀림 + ALLOW_REVISE → REVISING + 새 attempt, 다시 다 풀었어요 → SELF_CHECK', () => {
    const t = nextUnitStatus('SELF_CHECK', DEFAULT_POLICY, {
      type: 'SELF_CHECK',
      result: 'INCORRECT',
    });
    expect(t).toEqual({ status: 'REVISING', newAttempt: true });
    expect(nextUnitStatus('REVISING', DEFAULT_POLICY, { type: 'COMPLETE_REQUEST' }).status).toBe(
      'SELF_CHECK',
    );
  });

  it('WAIT_TEACHER / ON_WRONG 이면 틀림 → AWAITING_REVIEW, ALWAYS·TEACHER_CHECK 이면 맞아도 AWAITING_REVIEW', () => {
    const wait: UnitPolicy = { ...DEFAULT_POLICY, wrong: 'WAIT_TEACHER' };
    expect(
      nextUnitStatus('SELF_CHECK', wait, { type: 'SELF_CHECK', result: 'INCORRECT' }).status,
    ).toBe('AWAITING_REVIEW');
    const onWrong: UnitPolicy = { ...DEFAULT_POLICY, teacherCheck: 'ON_WRONG' };
    expect(
      nextUnitStatus('SELF_CHECK', onWrong, { type: 'SELF_CHECK', result: 'INCORRECT' }).status,
    ).toBe('AWAITING_REVIEW');
    expect(
      nextUnitStatus('SELF_CHECK', onWrong, { type: 'SELF_CHECK', result: 'CORRECT' }).status,
    ).toBe('COMPLETED');
    const always: UnitPolicy = { ...DEFAULT_POLICY, teacherCheck: 'ALWAYS' };
    expect(
      nextUnitStatus('SELF_CHECK', always, { type: 'SELF_CHECK', result: 'CORRECT' }).status,
    ).toBe('AWAITING_REVIEW');
    const tc: UnitPolicy = { ...DEFAULT_POLICY, progression: 'TEACHER_CHECK' };
    expect(nextUnitStatus('SELF_CHECK', tc, { type: 'SELF_CHECK', result: 'CORRECT' }).status).toBe(
      'AWAITING_REVIEW',
    );
  });

  it('강사 판정: 통과 → COMPLETED, 다시 풀기 → REVISING(새 attempt), 이월 → 상태 유지 + DEFERRED', () => {
    expect(
      nextUnitStatus('AWAITING_REVIEW', DEFAULT_POLICY, {
        type: 'TEACHER_REVIEW',
        result: 'PASSED',
      }),
    ).toEqual({ status: 'COMPLETED', newAttempt: false, teacherResult: 'PASSED' });
    expect(
      nextUnitStatus('AWAITING_REVIEW', DEFAULT_POLICY, {
        type: 'TEACHER_REVIEW',
        result: 'RETRY',
      }),
    ).toEqual({ status: 'REVISING', newAttempt: true, teacherResult: 'RETRY' });
    expect(
      nextUnitStatus('AWAITING_REVIEW', DEFAULT_POLICY, {
        type: 'TEACHER_REVIEW',
        result: 'DEFERRED',
      }),
    ).toEqual({ status: 'AWAITING_REVIEW', newAttempt: false, teacherResult: 'DEFERRED' });
  });

  it('잘못된 전이는 InvalidTransition', () => {
    expect(() => nextUnitStatus('COMPLETED', DEFAULT_POLICY, { type: 'COMPLETE_REQUEST' })).toThrow(
      InvalidTransition,
    );
    expect(() =>
      nextUnitStatus('SOLVING', DEFAULT_POLICY, { type: 'SELF_CHECK', result: 'CORRECT' }),
    ).toThrow(InvalidTransition);
    expect(() => nextUnitStatus('SELF_CHECK', DEFAULT_POLICY, { type: 'FIRST_STROKE' })).toThrow(
      InvalidTransition,
    );
    expect(() =>
      nextUnitStatus('SOLVING', DEFAULT_POLICY, { type: 'TEACHER_REVIEW', result: 'PASSED' }),
    ).toThrow(InvalidTransition);
  });

  it('필기 가능/정답 열람 가능 상태 (GRADE-01)', () => {
    expect(['READY', 'SOLVING', 'REVISING'].every((s) => isInkWritable(s as never))).toBe(true);
    expect(
      ['SELF_CHECK', 'AWAITING_REVIEW', 'COMPLETED'].some((s) => isInkWritable(s as never)),
    ).toBe(false);
    expect(['READY', 'SOLVING'].some((s) => isAnswerVisible(s as never))).toBe(false);
    expect(
      ['SELF_CHECK', 'REVISING', 'AWAITING_REVIEW', 'COMPLETED'].every((s) =>
        isAnswerVisible(s as never),
      ),
    ).toBe(true);
  });
});
