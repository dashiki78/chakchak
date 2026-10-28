import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { DeviceDto, StudentListItemDto } from '@chakchak/contracts';
import { api, ApiError } from '../api/client';

const POLL_MS = 5000;
const STATUS_LABEL: Record<string, string> = {
  READY: '시작 전',
  SOLVING: '풀이 중',
  SELF_CHECK: '자가채점',
  REVISING: '수정 중',
  AWAITING_REVIEW: '확인 대기',
  COMPLETED: '완료',
};

/**
 * 강사 PC: 태블릿 목록과 학생 인/아웃 (ADR-006).
 * 태블릿은 기기 계정으로 로그인만 해 두고, 여기서 학생을 지정(인)하거나 수업을 끝내고 해제(아웃)한다.
 */
export function DevicesPage() {
  const [devices, setDevices] = useState<DeviceDto[] | null>(null);
  const [students, setStudents] = useState<StudentListItemDto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [showAdd, setShowAdd] = useState(false);
  const [form, setForm] = useState({ name: '', loginId: '', password: '' });

  const load = useCallback(async () => {
    try {
      const [d, s] = await Promise.all([
        api<{ devices: DeviceDto[] }>('GET', '/devices'),
        api<{ students: StudentListItemDto[] }>('GET', '/students'),
      ]);
      setDevices(d.devices);
      setStudents(s.students);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : '불러오지 못했습니다.');
    }
  }, []);
  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), POLL_MS);
    return () => window.clearInterval(t);
  }, [load]);

  async function run(key: string, fn: () => Promise<unknown>) {
    setBusy(key);
    setError(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setError(e instanceof ApiError || e instanceof Error ? e.message : '실패했습니다.');
    } finally {
      setBusy(null);
    }
  }

  const assign = (d: DeviceDto) => {
    const studentId = picked[d.id];
    if (!studentId) return;
    return run(`assign:${d.id}`, async () => {
      await api(
        'POST',
        `/devices/${d.id}/assign`,
        { studentId },
        { idempotencyKey: crypto.randomUUID() },
      );
      setPicked((p) => ({ ...p, [d.id]: '' }));
    });
  };
  const release = (d: DeviceDto) =>
    run(`release:${d.id}`, () =>
      api('POST', `/devices/${d.id}/release`, undefined, { idempotencyKey: crypto.randomUUID() }),
    );
  const toggle = (d: DeviceDto) =>
    run(`toggle:${d.id}`, () =>
      api('PATCH', `/devices/${d.id}`, { status: d.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE' }),
    );
  const create = (ev: FormEvent) => {
    ev.preventDefault();
    void run('create', async () => {
      await api('POST', '/devices', form);
      setForm({ name: '', loginId: '', password: '' });
      setShowAdd(false);
    });
  };

  const free = students.filter((s) => !s.assignedDeviceName);

  return (
    <>
      <div className="topbar">
        <div>
          <h1>태블릿 · 학생 인/아웃</h1>
          <span className="muted small">
            태블릿은 기기 계정으로 로그인만 해 두고, 여기서 학생을 지정합니다. 5초마다 갱신.
          </span>
        </div>
        <button onClick={() => setShowAdd((v) => !v)}>{showAdd ? '닫기' : '태블릿 추가'}</button>
      </div>

      {showAdd && (
        <section className="panel">
          <h2>태블릿 기기 계정 만들기</h2>
          <form className="row" onSubmit={create}>
            <input
              placeholder="기기 이름 (예: 태블릿 7)"
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              required
            />
            <input
              placeholder="로그인 아이디 (예: tablet-7)"
              value={form.loginId}
              onChange={(e) => setForm({ ...form, loginId: e.target.value })}
              required
              autoCapitalize="off"
            />
            <input
              type="password"
              placeholder="비밀번호 (4자 이상)"
              value={form.password}
              onChange={(e) => setForm({ ...form, password: e.target.value })}
              required
              autoComplete="new-password"
            />
            <button className="primary" type="submit" disabled={busy === 'create'}>
              만들기
            </button>
          </form>
          <p className="muted small">
            만든 아이디·비밀번호로 태블릿의 ‘태블릿 로그인’에 들어갑니다.
          </p>
        </section>
      )}

      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <section className="panel">
        {devices === null && <p className="muted">불러오는 중…</p>}
        {devices && devices.length === 0 && (
          <p className="muted">등록된 태블릿이 없습니다. ‘태블릿 추가’로 기기 계정을 만드세요.</p>
        )}
        {devices && devices.length > 0 && (
          <table className="table devices">
            <thead>
              <tr>
                <th>태블릿</th>
                <th>접속</th>
                <th>현재 학생</th>
                <th>진행</th>
                <th>학생 인 / 아웃</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {devices.map((d) => {
                const a = d.assignment;
                return (
                  <tr key={d.id} className={d.status === 'INACTIVE' ? 'inactive' : ''}>
                    <td>
                      <strong>{d.name}</strong>
                      <div className="muted small">{d.loginId}</div>
                    </td>
                    <td>
                      {d.status === 'INACTIVE' ? (
                        <span className="badge">비활성</span>
                      ) : d.online ? (
                        <span className="badge ok">온라인</span>
                      ) : (
                        <span className="badge warn">{d.lastSeenAt ? '연결 끊김' : '미접속'}</span>
                      )}
                    </td>
                    <td>
                      {a ? (
                        <>
                          <strong>{a.studentName}</strong>
                          <div className="muted small">
                            {new Date(a.assignedAt).toLocaleTimeString('ko-KR', {
                              hour: '2-digit',
                              minute: '2-digit',
                            })}{' '}
                            인
                          </div>
                        </>
                      ) : (
                        <span className="muted">대기 (학생 없음)</span>
                      )}
                    </td>
                    <td>
                      {a ? (
                        a.activity ? (
                          <>
                            {a.activity.blockTitle}
                            <div className="muted small">
                              {a.activity.position.index + 1}/{a.activity.position.total} ·{' '}
                              {STATUS_LABEL[a.activity.status] ?? a.activity.status}
                            </div>
                          </>
                        ) : a.progress.total > 0 ? (
                          <span className="badge ok">
                            오늘 활동 {a.progress.completed}/{a.progress.total} 완료
                          </span>
                        ) : (
                          <span className="muted small">배정된 활동 없음</span>
                        )
                      ) : (
                        '-'
                      )}
                    </td>
                    <td>
                      {d.status === 'ACTIVE' && (
                        <div className="row">
                          <select
                            value={picked[d.id] ?? ''}
                            onChange={(e) => setPicked((p) => ({ ...p, [d.id]: e.target.value }))}
                            aria-label={`${d.name} 학생 선택`}
                          >
                            <option value="">학생 선택…</option>
                            {free.map((s) => (
                              <option key={s.id} value={s.id}>
                                {s.displayName}
                                {s.grade ? ` (${s.grade})` : ''}
                                {s.inTodaySession ? '' : ' · 오늘 수업 없음'}
                              </option>
                            ))}
                            {students
                              .filter(
                                (s) => s.assignedDeviceName && s.assignedDeviceName !== d.name,
                              )
                              .map((s) => (
                                <option key={s.id} value={s.id}>
                                  {s.displayName} · {s.assignedDeviceName}에서 옮기기
                                </option>
                              ))}
                          </select>
                          <button
                            className="primary"
                            disabled={!picked[d.id] || busy !== null}
                            onClick={() => void assign(d)}
                          >
                            {busy === `assign:${d.id}` ? '…' : a ? '교체' : '인'}
                          </button>
                          {a && (
                            <button disabled={busy !== null} onClick={() => void release(d)}>
                              {busy === `release:${d.id}` ? '…' : '아웃'}
                            </button>
                          )}
                        </div>
                      )}
                    </td>
                    <td>
                      <button
                        className="small-link"
                        disabled={busy !== null}
                        onClick={() => void toggle(d)}
                      >
                        {d.status === 'ACTIVE' ? '비활성화' : '다시 활성화'}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
}
