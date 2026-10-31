import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import type {
  BlockCommandResponse,
  BlockListItemDto,
  PastPlanDto,
  PlanBlockDto,
  SessionDto,
  StudentListItemDto,
  StudentPlanDto,
  UnitPolicyDto,
} from '@chakchak/contracts';
import { api, ApiError } from '../api/client';
import { FallbackPanel } from './FallbackPanel';
import { AssetImage } from '../components/AssetImage';

const KIND_LABEL: Record<string, string> = {
  CONCEPT: '개념 설명',
  VIDEO: '동영상',
  SINGLE_PROBLEM: '한 문제',
  INDEPENDENT_SET: '독립 문제',
};
const EXEC_LABEL: Record<string, string> = {
  NOT_STARTED: '시작 전',
  ACTIVE: '진행 중',
  COMPLETED: '완료',
  DEFERRED: '이월',
};
const SESSION_LABEL: Record<string, string> = { SCHEDULED: '예정', LIVE: '진행 중', ENDED: '종료' };
const DEFAULT_POLICY: UnitPolicyDto = {
  progression: 'SELF_PROCEED',
  wrong: 'ALLOW_REVISE',
  teacherCheck: 'NONE',
};

/** 편집 중인 항목. 서버 DTO에 로컬 키를 더한 것. 새 항목은 id가 없다. */
interface DraftBlock {
  key: string;
  id?: string;
  blockVersionId: string;
  title: string;
  kind: string;
  version: number;
  versionStatus: 'DRAFT' | 'PUBLISHED';
  thumbnailAssetId: string | null;
  unitCount: number;
  estimatedMinutes: number | null;
  policy: UnitPolicyDto;
  locked: boolean;
  execution: PlanBlockDto['execution'];
}

function fromDto(b: PlanBlockDto): DraftBlock {
  return {
    key: b.id,
    id: b.id,
    blockVersionId: b.blockVersionId,
    title: b.title,
    kind: b.kind,
    version: b.version,
    versionStatus: b.versionStatus,
    thumbnailAssetId: b.thumbnailAssetId,
    unitCount: b.unitCount,
    estimatedMinutes: b.estimatedMinutes,
    policy: b.policy,
    locked: b.locked,
    execution: b.execution,
  };
}

interface Draft {
  feedbackManual: string;
  requiredGoal: string;
  optionalGoal: string;
  blocks: DraftBlock[];
}

function draftOf(p: StudentPlanDto): Draft {
  return {
    feedbackManual: p.feedbackManual ?? '',
    requiredGoal: p.requiredGoal ?? '',
    optionalGoal: p.optionalGoal ?? '',
    blocks: p.blocks.map(fromDto),
  };
}

function sameDraft(a: Draft, b: Draft): boolean {
  if (a.feedbackManual !== b.feedbackManual) return false;
  if (a.requiredGoal !== b.requiredGoal) return false;
  if (a.optionalGoal !== b.optionalGoal) return false;
  if (a.blocks.length !== b.blocks.length) return false;
  return a.blocks.every((x, i) => {
    const y = b.blocks[i]!;
    return (
      x.id === y.id &&
      x.blockVersionId === y.blockVersionId &&
      x.estimatedMinutes === y.estimatedMinutes &&
      x.policy.progression === y.policy.progression &&
      x.policy.wrong === y.policy.wrong &&
      x.policy.teacherCheck === y.policy.teacherCheck
    );
  });
}

/**
 * 학생별 수업계획 편집 (03 §5): 학생 탭 → 피드백·목표 → 블록 검색·추가 → 순서 조정 → 시간·확인 기준 → 게시.
 * 게시 후에는 이미 시작한 항목이 잠기고 그 뒤만 바꿀 수 있다. 서버 ACK 전에는 ‘저장됨’이라 하지 않는다.
 */
export function SessionPlanPage() {
  const { sessionId = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const [session, setSession] = useState<SessionDto | null>(null);
  const [plan, setPlan] = useState<StudentPlanDto | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [students, setStudents] = useState<StudentListItemDto[]>([]);
  const [addStudentId, setAddStudentId] = useState('');
  const [candidates, setCandidates] = useState<PastPlanDto[]>([]);
  const [copyFrom, setCopyFrom] = useState('');

  const selectedPlanId = params.get('plan') ?? session?.students[0]?.plan.id ?? null;

  const loadSession = useCallback(async () => {
    const s = await api<SessionDto>('GET', `/sessions/${sessionId}`);
    setSession(s);
    return s;
  }, [sessionId]);

  const loadPlan = useCallback(async (planId: string) => {
    const p = await api<StudentPlanDto>('GET', `/plans/${planId}`);
    setPlan(p);
    setDraft(draftOf(p));
    setSavedAt(null);
    setNotice(null);
    if (p.status === 'DRAFT') {
      api<{ candidates: PastPlanDto[] }>('GET', `/plans/${planId}/copy-candidates`)
        .then((r) => setCandidates(r.candidates))
        .catch(() => setCandidates([]));
    } else setCandidates([]);
    return p;
  }, []);

  useEffect(() => {
    loadSession().catch((e) => setError(e instanceof Error ? e.message : '불러오지 못했습니다.'));
    api<{ students: StudentListItemDto[] }>('GET', '/students')
      .then((r) => setStudents(r.students))
      .catch(() => undefined);
  }, [loadSession]);

  useEffect(() => {
    if (!selectedPlanId) return;
    setPlan(null);
    setDraft(null);
    loadPlan(selectedPlanId).catch((e) =>
      setError(e instanceof Error ? e.message : '계획을 불러오지 못했습니다.'),
    );
  }, [selectedPlanId, loadPlan]);

  const dirty = !!plan && !!draft && !sameDraft(draft, draftOf(plan));
  const totalMinutes = draft?.blocks.reduce((s, b) => s + (b.estimatedMinutes ?? 0), 0) ?? 0;
  const remaining = (session?.durationMinutes ?? 0) - totalMinutes;
  const editable = !!session && session.status !== 'ENDED';

  async function run(label: string, fn: () => Promise<void>) {
    setBusy(label);
    setError(null);
    setNotice(null);
    try {
      await fn();
    } catch (e) {
      if (
        e instanceof ApiError &&
        (e.code === 'REVISION_CONFLICT' || e.code === 'INVALID_TRANSITION')
      ) {
        setError(e.message);
        if (e.code === 'REVISION_CONFLICT' && plan) await loadPlan(plan.id);
      } else setError(e instanceof Error ? e.message : '실패했습니다.');
    } finally {
      setBusy(null);
    }
  }

  const toRequest = (d: Draft, revision: number) => ({
    expectedRevision: revision,
    feedbackManual: d.feedbackManual.trim() || null,
    requiredGoal: d.requiredGoal.trim() || null,
    optionalGoal: d.optionalGoal.trim() || null,
    blocks: d.blocks.map((b) => ({
      ...(b.id ? { id: b.id } : {}),
      blockVersionId: b.blockVersionId,
      estimatedMinutes: b.estimatedMinutes,
      policy: b.policy,
    })),
  });

  /** 서버 저장. 응답(ACK)이 와야 저장됨으로 표시한다. */
  const save = async (): Promise<StudentPlanDto | null> => {
    if (!plan || !draft) return null;
    const p = await api<StudentPlanDto>(
      'PUT',
      `/plans/${plan.id}`,
      toRequest(draft, plan.revision),
    );
    setPlan(p);
    setDraft(draftOf(p));
    setSavedAt(new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' }));
    await loadSession();
    return p;
  };

  const publish = () =>
    run('publish', async () => {
      if (!plan) return;
      const saved = dirty ? await save() : plan;
      if (!saved) return;
      const p = await api<StudentPlanDto>(
        'POST',
        `/plans/${plan.id}/publish`,
        { expectedRevision: saved.revision },
        { idempotencyKey: crypto.randomUUID() },
      );
      setPlan(p);
      setDraft(draftOf(p));
      setSavedAt(new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' }));
      setNotice('계획을 게시했습니다. 학생 태블릿에 배정되었습니다.');
      await loadSession();
    });

  const copy = () =>
    run('copy', async () => {
      if (!plan || !copyFrom) return;
      const p = await api<StudentPlanDto>(
        'POST',
        `/plans/${plan.id}/copy`,
        { expectedRevision: plan.revision, fromPlanId: copyFrom },
        { idempotencyKey: crypto.randomUUID() },
      );
      setPlan(p);
      setDraft(draftOf(p));
      setCopyFrom('');
      setNotice('지난 계획의 블록을 복사했습니다. 확인 후 저장·게시하세요.');
    });

  const addStudent = () =>
    run('addStudent', async () => {
      if (!addStudentId) return;
      await api('POST', `/sessions/${sessionId}/students`, { studentId: addStudentId });
      setAddStudentId('');
      await loadSession();
    });

  const sessionAction = (kind: 'start' | 'end') =>
    run(kind, async () => {
      if (
        kind === 'end' &&
        !window.confirm('수업을 종료할까요? 종료 후에는 계획을 바꿀 수 없습니다.')
      )
        return;
      const s = await api<SessionDto>('POST', `/sessions/${sessionId}/${kind}`);
      setSession(s);
    });

  /** 개념 설명 시작/끝, 동영상 강사 완료 (02 §3). 수행 revision으로 경쟁 변경을 막는다. */
  const blockCommand = (b: DraftBlock, cmd: 'start' | 'complete' | 'defer') =>
    run(`${cmd}:${b.key}`, async () => {
      if (!b.execution || !plan) return;
      if (
        cmd === 'defer' &&
        !window.confirm(
          `‘${b.title}’을(를) 다음 시간으로 이월할까요? 남은 단위는 완료로 바뀌지 않습니다.`,
        )
      )
        return;
      const cur = await api<StudentPlanDto>('GET', `/plans/${plan.id}`);
      const fresh = cur.blocks.find((x) => x.id === b.id)?.execution;
      if (!fresh) throw new Error('수행 정보를 찾을 수 없습니다. 화면을 다시 불러오세요.');
      await api<BlockCommandResponse>(
        'POST',
        `/block-executions/${fresh.id}/${cmd}`,
        { expectedRevision: fresh.revision },
        { idempotencyKey: crypto.randomUUID() },
      );
      await loadPlan(plan.id);
      await loadSession();
    });

  // ---- 항목 편집 ----
  const update = (fn: (d: Draft) => Draft) => setDraft((d) => (d ? fn(d) : d));
  const move = (i: number, dir: -1 | 1) =>
    update((d) => {
      const j = i + dir;
      if (j < 0 || j >= d.blocks.length) return d;
      if (d.blocks[i]!.locked || d.blocks[j]!.locked) return d;
      const blocks = [...d.blocks];
      [blocks[i], blocks[j]] = [blocks[j]!, blocks[i]!];
      return { ...d, blocks };
    });
  const remove = (i: number) =>
    update((d) => (d.blocks[i]!.locked ? d : { ...d, blocks: d.blocks.filter((_, k) => k !== i) }));
  const patch = (i: number, p: Partial<DraftBlock>) =>
    update((d) => ({ ...d, blocks: d.blocks.map((b, k) => (k === i ? { ...b, ...p } : b)) }));
  const add = (b: BlockListItemDto) => {
    const v = b.latestVersion;
    update((d) => ({
      ...d,
      blocks: [
        ...d.blocks,
        {
          key: crypto.randomUUID(),
          blockVersionId:
            b.publishedVersionId && v.status === 'DRAFT' ? b.publishedVersionId : v.id,
          title: b.title,
          kind: b.kind,
          version: v.version,
          versionStatus: b.publishedVersionId ? 'PUBLISHED' : v.status,
          thumbnailAssetId: b.thumbnailAssetId,
          unitCount: b.answerSummary.total,
          estimatedMinutes: null,
          policy: DEFAULT_POLICY,
          locked: false,
          execution: null,
        },
      ],
    }));
  };

  if (error && !session)
    return (
      <>
        <div className="topbar">
          <h1>수업계획</h1>
          <Link className="btn" to="/teacher/sessions">
            수업 목록
          </Link>
        </div>
        <p className="error">{error}</p>
      </>
    );
  if (!session) return <p className="muted">불러오는 중…</p>;

  const inSession = new Set(session.students.map((s) => s.studentId));
  const addable = students.filter((s) => !inSession.has(s.id));

  return (
    <>
      <div className="topbar">
        <div>
          <h1>
            {session.localDate} · {session.className}
          </h1>
          <span className="muted small">
            {new Date(session.startsAt).toLocaleTimeString('ko-KR', {
              hour: '2-digit',
              minute: '2-digit',
            })}{' '}
            시작 · {session.durationMinutes}분 · 담당 {session.teacherName} ·{' '}
            <span className={`badge ${session.status === 'LIVE' ? 'ok' : ''}`}>
              {SESSION_LABEL[session.status]}
            </span>
          </span>
        </div>
        <div className="row">
          {session.status === 'SCHEDULED' && (
            <button disabled={busy !== null} onClick={() => void sessionAction('start')}>
              수업 시작
            </button>
          )}
          {session.status !== 'ENDED' && (
            <button disabled={busy !== null} onClick={() => void sessionAction('end')}>
              수업 종료
            </button>
          )}
          <Link className="btn" to={`/teacher/sessions/${sessionId}/live`}>
            강사 라이브
          </Link>
          <Link className="btn" to="/teacher/sessions">
            수업 목록
          </Link>
        </div>
      </div>

      {/* 학생 탭 */}
      <div className="student-tabs" role="tablist">
        {session.students.map((s) => {
          const active = s.plan.id === selectedPlanId;
          return (
            <button
              key={s.sessionStudentId}
              role="tab"
              aria-selected={active}
              className={`student-tab ${active ? 'active' : ''}`}
              onClick={() => {
                if (
                  dirty &&
                  !window.confirm('저장하지 않은 변경이 있습니다. 다른 학생으로 이동할까요?')
                )
                  return;
                setParams({ plan: s.plan.id });
              }}
            >
              <strong>{s.displayName}</strong>
              <span className="muted small">
                {s.plan.status === 'PUBLISHED'
                  ? s.progress.total > 0
                    ? `게시 · ${s.progress.completed}/${s.progress.total} 완료`
                    : '게시'
                  : s.plan.blockCount > 0
                    ? `초안 · 블록 ${s.plan.blockCount}`
                    : '계획 없음'}
              </span>
            </button>
          );
        })}
        {editable && addable.length > 0 && (
          <div className="row add-student">
            <select
              value={addStudentId}
              onChange={(e) => setAddStudentId(e.target.value)}
              aria-label="학생 추가"
            >
              <option value="">학생 추가…</option>
              {addable.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.displayName}
                  {s.grade ? ` (${s.grade})` : ''}
                </option>
              ))}
            </select>
            <button disabled={!addStudentId || busy !== null} onClick={() => void addStudent()}>
              추가
            </button>
          </div>
        )}
      </div>

      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {notice && <p className="status">{notice}</p>}

      {session.students.length === 0 && (
        <section className="panel">
          <p className="muted">이 수업에 학생이 없습니다. 위에서 학생을 추가하세요.</p>
        </section>
      )}

      {plan && draft && (
        <div className="plan-grid">
          <section className="panel plan-editor">
            <div className="row plan-head">
              <h2>
                {plan.studentName}의 계획{' '}
                <span className={`badge ${plan.status === 'PUBLISHED' ? 'ok' : 'draft'}`}>
                  {plan.status === 'PUBLISHED' ? '게시됨' : '초안'}
                </span>
              </h2>
              <span className="muted small plan-save-state" data-dirty={dirty}>
                {dirty
                  ? '저장되지 않은 변경'
                  : savedAt
                    ? `서버 저장됨 ${savedAt}`
                    : plan.publishedAt
                      ? `게시 ${new Date(plan.publishedAt).toLocaleTimeString('ko-KR', {
                          hour: '2-digit',
                          minute: '2-digit',
                        })}`
                      : '변경 없음'}
              </span>
            </div>

            <label className="field">
              <span>웰던 피드백 (강사가 확인해 직접 기록)</span>
              <textarea
                rows={2}
                value={draft.feedbackManual}
                disabled={!editable}
                onChange={(e) => update((d) => ({ ...d, feedbackManual: e.target.value }))}
                placeholder="예: 일차방정식 응용 정답률 60%, 이항 실수 반복"
              />
            </label>
            <div className="row">
              <label className="field grow">
                <span>오늘 필수 목표</span>
                <input
                  value={draft.requiredGoal}
                  disabled={!editable}
                  onChange={(e) => update((d) => ({ ...d, requiredGoal: e.target.value }))}
                  placeholder="예: 확인문제 1~3 완료"
                />
              </label>
              <label className="field grow">
                <span>여유 목표</span>
                <input
                  value={draft.optionalGoal}
                  disabled={!editable}
                  onChange={(e) => update((d) => ({ ...d, optionalGoal: e.target.value }))}
                  placeholder="예: 심화 1문제"
                />
              </label>
            </div>

            <h2 className="blocks-title">
              블록 순서{' '}
              <span className="muted small">
                {draft.blocks.length}개 · 예상 {totalMinutes}분 /{session.durationMinutes}분
                {remaining < 0 ? (
                  <span className="badge warn"> {-remaining}분 초과</span>
                ) : (
                  <span className="badge"> 남는 시간 {remaining}분</span>
                )}
              </span>
            </h2>
            {draft.blocks.length === 0 && (
              <p className="muted">
                오른쪽 보관함에서 블록을 추가하세요. 네 종류 블록을 어떤 순서로든 섞을 수 있습니다.
              </p>
            )}
            <ol className="plan-blocks">
              {draft.blocks.map((b, i) => (
                <li key={b.key} className={`plan-block ${b.locked ? 'locked' : ''}`}>
                  <div className="order">
                    <span className="num">{i + 1}</span>
                    <button
                      title="위로"
                      aria-label={`${b.title} 위로`}
                      disabled={!editable || i === 0 || b.locked || draft.blocks[i - 1]!.locked}
                      onClick={() => move(i, -1)}
                    >
                      ↑
                    </button>
                    <button
                      title="아래로"
                      aria-label={`${b.title} 아래로`}
                      disabled={!editable || i === draft.blocks.length - 1 || b.locked}
                      onClick={() => move(i, 1)}
                    >
                      ↓
                    </button>
                  </div>
                  <div className="thumb">
                    {b.thumbnailAssetId ? (
                      <AssetImage assetId={b.thumbnailAssetId} />
                    ) : (
                      <span className="muted small">{KIND_LABEL[b.kind]}</span>
                    )}
                  </div>
                  <div className="body">
                    <div className="row">
                      <strong>{b.title}</strong>
                      <span className="badge">{KIND_LABEL[b.kind] ?? b.kind}</span>
                      <span className={`badge ${b.versionStatus === 'PUBLISHED' ? 'ok' : 'warn'}`}>
                        {b.versionStatus === 'PUBLISHED'
                          ? `게시 v${b.version}`
                          : `초안 v${b.version} · 게시 필요`}
                      </span>
                      {b.unitCount > 1 && <span className="badge">{b.unitCount}단위</span>}
                      {b.execution && (
                        <span
                          className={`badge ${b.execution.status === 'COMPLETED' ? 'ok' : b.execution.status === 'ACTIVE' ? 'draft' : ''}`}
                        >
                          {EXEC_LABEL[b.execution.status]}
                          {b.execution.unitsTotal > 1 &&
                            ` ${b.execution.unitsCompleted}/${b.execution.unitsTotal}`}
                        </span>
                      )}
                      {b.locked && <span className="badge warn">잠김 · 시작한 항목</span>}
                      {editable &&
                        b.execution &&
                        b.execution.status !== 'COMPLETED' &&
                        b.execution.status !== 'DEFERRED' && (
                          <button
                            className="small-cmd"
                            disabled={busy !== null}
                            title="다음 시간으로 이월"
                            onClick={() => void blockCommand(b, 'defer')}
                          >
                            이월
                          </button>
                        )}
                      {editable &&
                        b.execution &&
                        b.execution.status !== 'COMPLETED' &&
                        b.execution.status !== 'DEFERRED' &&
                        (b.kind === 'CONCEPT' || b.kind === 'VIDEO') && (
                          <span className="row block-cmds">
                            {b.kind === 'CONCEPT' && b.execution.status === 'NOT_STARTED' && (
                              <button
                                className="small-cmd"
                                disabled={busy !== null}
                                onClick={() => void blockCommand(b, 'start')}
                              >
                                설명 시작
                              </button>
                            )}
                            <button
                              className="small-cmd primary"
                              disabled={busy !== null}
                              onClick={() => void blockCommand(b, 'complete')}
                            >
                              {b.kind === 'CONCEPT' ? '설명 끝 · 다음으로' : '다 본 것으로 처리'}
                            </button>
                          </span>
                        )}
                    </div>
                    <div className="row small controls">
                      <label>
                        예상{' '}
                        <input
                          type="number"
                          min={0}
                          max={600}
                          className="minutes"
                          disabled={!editable}
                          value={b.estimatedMinutes ?? ''}
                          onChange={(e) =>
                            patch(i, {
                              estimatedMinutes:
                                e.target.value === '' ? null : Number(e.target.value),
                            })
                          }
                        />{' '}
                        분
                      </label>
                      <label>
                        진행{' '}
                        <select
                          disabled={!editable}
                          value={b.policy.progression}
                          onChange={(e) =>
                            patch(i, {
                              policy: {
                                ...b.policy,
                                progression: e.target.value as UnitPolicyDto['progression'],
                              },
                            })
                          }
                        >
                          <option value="SELF_PROCEED">스스로 다음으로</option>
                          <option value="TEACHER_CHECK">강사 확인 후 다음</option>
                        </select>
                      </label>
                      <label>
                        오답{' '}
                        <select
                          disabled={!editable}
                          value={b.policy.wrong}
                          onChange={(e) =>
                            patch(i, {
                              policy: {
                                ...b.policy,
                                wrong: e.target.value as UnitPolicyDto['wrong'],
                              },
                            })
                          }
                        >
                          <option value="ALLOW_REVISE">바로 고치기</option>
                          <option value="WAIT_TEACHER">강사 대기</option>
                        </select>
                      </label>
                      <label>
                        강사 확인{' '}
                        <select
                          disabled={!editable}
                          value={b.policy.teacherCheck}
                          onChange={(e) =>
                            patch(i, {
                              policy: {
                                ...b.policy,
                                teacherCheck: e.target.value as UnitPolicyDto['teacherCheck'],
                              },
                            })
                          }
                        >
                          <option value="NONE">없음</option>
                          <option value="ON_WRONG">틀렸을 때</option>
                          <option value="ALWAYS">항상</option>
                        </select>
                      </label>
                      <button
                        className="small-link"
                        disabled={!editable || b.locked}
                        onClick={() => remove(i)}
                      >
                        제거
                      </button>
                    </div>
                  </div>
                </li>
              ))}
            </ol>

            {editable && (
              <div className="row plan-actions">
                <button
                  className={plan.status === 'PUBLISHED' ? 'primary' : ''}
                  disabled={!dirty || busy !== null}
                  onClick={() => void run('save', async () => void (await save()))}
                >
                  {busy === 'save'
                    ? '저장 중…'
                    : plan.status === 'PUBLISHED'
                      ? '변경 저장 (즉시 배정)'
                      : '초안 저장'}
                </button>
                {plan.status === 'DRAFT' && (
                  <button
                    className="primary"
                    disabled={busy !== null || draft.blocks.length === 0}
                    onClick={() => void publish()}
                  >
                    {busy === 'publish' ? '게시 중…' : dirty ? '저장 후 게시' : '계획 게시'}
                  </button>
                )}
                {plan.status === 'DRAFT' && candidates.length > 0 && (
                  <>
                    <select
                      value={copyFrom}
                      onChange={(e) => setCopyFrom(e.target.value)}
                      aria-label="지난 계획 복사"
                    >
                      <option value="">지난 계획 복사…</option>
                      {candidates.map((c) => (
                        <option key={c.planId} value={c.planId}>
                          {c.localDate} {c.className} · {c.blockTitles.slice(0, 3).join(', ')}
                          {c.blockCount > 3 ? ` 외 ${c.blockCount - 3}` : ''}
                        </option>
                      ))}
                    </select>
                    <button disabled={!copyFrom || busy !== null} onClick={() => void copy()}>
                      복사
                    </button>
                  </>
                )}
                {plan.status === 'PUBLISHED' && (
                  <span className="muted small">
                    게시된 계획입니다. 시작하지 않은 항목만 바꿀 수 있고, 저장하면 바로 태블릿에
                    반영됩니다.
                  </span>
                )}
              </div>
            )}
            {!editable && <p className="muted small">끝난 수업의 계획은 읽기 전용입니다.</p>}
          </section>

          <BlockPicker
            disabled={!editable}
            planPublished={plan.status === 'PUBLISHED'}
            onAdd={add}
          />
          <FallbackPanel
            planId={plan.id}
            policy={plan.fallback}
            editable={editable}
            onSaved={(fb) => setPlan((cur) => (cur ? { ...cur, fallback: fb } : cur))}
          />
        </div>
      )}
    </>
  );
}

/** 보관함에서 블록 검색·추가. 게시된 계획에는 게시된 블록만 추가할 수 있다 (서버도 검사). */
function BlockPicker({
  disabled,
  planPublished,
  onAdd,
}: {
  disabled: boolean;
  planPublished: boolean;
  onAdd: (b: BlockListItemDto) => void;
}) {
  const [q, setQ] = useState('');
  const [kind, setKind] = useState('');
  const [debounced, setDebounced] = useState('');
  const [blocks, setBlocks] = useState<BlockListItemDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(q.trim()), 250);
    return () => clearTimeout(t);
  }, [q]);
  useEffect(() => {
    const params = new URLSearchParams();
    if (kind) params.set('kind', kind);
    if (debounced) params.set('q', debounced);
    let alive = true;
    api<{ blocks: BlockListItemDto[] }>('GET', `/blocks${params.size ? `?${params}` : ''}`)
      .then((r) => alive && setBlocks(r.blocks))
      .catch((e) => alive && setError(e instanceof Error ? e.message : '불러오지 못했습니다.'));
    return () => {
      alive = false;
    };
  }, [kind, debounced]);

  const list = useMemo(() => blocks ?? [], [blocks]);

  return (
    <aside className="panel block-picker">
      <h2>블록 보관함</h2>
      <div className="row filters">
        <input placeholder="이름·교재 검색" value={q} onChange={(e) => setQ(e.target.value)} />
        <select value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="">모든 종류</option>
          <option value="SINGLE_PROBLEM">한 문제</option>
          <option value="CONCEPT">개념 설명</option>
          <option value="VIDEO">동영상</option>
          <option value="INDEPENDENT_SET">독립 문제</option>
        </select>
      </div>
      {error && <p className="error">{error}</p>}
      {blocks === null && !error && <p className="muted">불러오는 중…</p>}
      {blocks && blocks.length === 0 && (
        <p className="muted small">
          블록이 없습니다. <Link to="/teacher/materials">PDF 교재함</Link>에서 문제를 크롭해
          만드세요.
        </p>
      )}
      <ul className="picker-list">
        {list.map((b) => {
          const published = !!b.publishedVersionId;
          const canAdd = !disabled && (published || !planPublished);
          return (
            <li key={b.templateId}>
              <div className="thumb">
                {b.thumbnailAssetId ? (
                  <AssetImage assetId={b.thumbnailAssetId} />
                ) : (
                  <span className="muted small">{KIND_LABEL[b.kind]}</span>
                )}
              </div>
              <div className="body">
                <strong>{b.title}</strong>
                <div className="muted small">
                  {KIND_LABEL[b.kind]}
                  {b.source && ` · ${b.source.textbookTitle} p.${b.source.pageIndex + 1}`}
                </div>
                <div className="badges">
                  {published ? (
                    <span className="badge ok">게시됨</span>
                  ) : (
                    <span className="badge warn">초안 · 게시 전</span>
                  )}
                </div>
              </div>
              <button
                disabled={!canAdd}
                title={
                  !published && planPublished
                    ? '게시된 계획에는 게시된 블록만 넣을 수 있습니다'
                    : undefined
                }
                onClick={() => onAdd(b)}
              >
                추가
              </button>
            </li>
          );
        })}
      </ul>
    </aside>
  );
}
