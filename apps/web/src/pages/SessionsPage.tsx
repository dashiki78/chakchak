import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import type { ClassDto, SessionListItemDto } from '@chakchak/contracts';
import { api } from '../api/client';

const STATUS_LABEL: Record<string, string> = {
  SCHEDULED: '예정',
  LIVE: '진행 중',
  ENDED: '종료',
};

function seoulToday(): string {
  const d = new Date(Date.now() + 9 * 3600_000);
  return d.toISOString().slice(0, 10);
}

/**
 * 수업 목록 (오늘·예정·지난 수업)과 수업 만들기. 수업을 열면 학생별 계획 편집 화면으로 간다 (03 §1, §5).
 */
export function SessionsPage() {
  const [sessions, setSessions] = useState<SessionListItemDto[] | null>(null);
  const [classes, setClasses] = useState<ClassDto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({
    classId: '',
    localDate: seoulToday(),
    startTime: '19:00',
    durationMinutes: 120,
  });
  const [picked, setPicked] = useState<Set<string>>(new Set());

  const load = useCallback(async () => {
    try {
      const [s, c] = await Promise.all([
        api<{ sessions: SessionListItemDto[] }>('GET', '/sessions'),
        api<{ classes: ClassDto[] }>('GET', '/classes'),
      ]);
      setSessions(s.sessions);
      setClasses(c.classes);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : '불러오지 못했습니다.');
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const cls = classes.find((c) => c.id === form.classId);
  useEffect(() => {
    // 반을 고르면 등록 학생 전원 선택
    setPicked(new Set(cls?.students.map((s) => s.id) ?? []));
  }, [cls]);

  const create = async (ev: FormEvent) => {
    ev.preventDefault();
    if (!form.classId) return;
    setBusy(true);
    setError(null);
    try {
      await api(
        'POST',
        '/sessions',
        {
          classId: form.classId,
          localDate: form.localDate,
          startTime: form.startTime,
          durationMinutes: form.durationMinutes,
          studentIds: [...picked],
        },
        { idempotencyKey: crypto.randomUUID() },
      );
      setShowCreate(false);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : '수업을 만들지 못했습니다.');
    } finally {
      setBusy(false);
    }
  };

  const today = seoulToday();
  const groups: { title: string; items: SessionListItemDto[] }[] = sessions
    ? [
        { title: '오늘', items: sessions.filter((s) => s.localDate === today) },
        {
          title: '예정',
          items: sessions
            .filter((s) => s.localDate > today)
            .sort((a, b) => a.localDate.localeCompare(b.localDate)),
        },
        { title: '지난 수업 (14일)', items: sessions.filter((s) => s.localDate < today) },
      ]
    : [];

  return (
    <>
      <div className="topbar">
        <div>
          <h1>오늘 수업 · 계획</h1>
          <span className="muted small">
            수업을 열어 학생별로 블록을 고르고 순서를 정한 뒤 게시하면 태블릿에 배정됩니다.
          </span>
        </div>
        <button className="primary" onClick={() => setShowCreate((v) => !v)}>
          {showCreate ? '닫기' : '수업 만들기'}
        </button>
      </div>

      {showCreate && (
        <section className="panel">
          <h2>수업 만들기</h2>
          <form onSubmit={(e) => void create(e)} className="session-form">
            <label className="field">
              <span>반</span>
              <select
                value={form.classId}
                onChange={(e) => setForm({ ...form, classId: e.target.value })}
                required
              >
                <option value="">반 선택…</option>
                {classes.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} ({c.students.length}명
                    {c.teachers.length
                      ? ` · ${c.teachers.map((t) => t.displayName).join(', ')}`
                      : ''}
                    )
                  </option>
                ))}
              </select>
            </label>
            <div className="row">
              <label className="field">
                <span>날짜</span>
                <input
                  type="date"
                  value={form.localDate}
                  onChange={(e) => setForm({ ...form, localDate: e.target.value })}
                  required
                />
              </label>
              <label className="field">
                <span>시작</span>
                <input
                  type="time"
                  value={form.startTime}
                  onChange={(e) => setForm({ ...form, startTime: e.target.value })}
                  required
                />
              </label>
              <label className="field">
                <span>길이(분)</span>
                <input
                  type="number"
                  min={10}
                  max={600}
                  value={form.durationMinutes}
                  onChange={(e) => setForm({ ...form, durationMinutes: Number(e.target.value) })}
                  required
                />
              </label>
            </div>
            {cls && (
              <div className="field">
                <span>참여 학생 ({picked.size}명)</span>
                <div className="row">
                  {cls.students.map((s) => (
                    <label key={s.id} className="check">
                      <input
                        type="checkbox"
                        checked={picked.has(s.id)}
                        onChange={(e) => {
                          const n = new Set(picked);
                          if (e.target.checked) n.add(s.id);
                          else n.delete(s.id);
                          setPicked(n);
                        }}
                      />
                      {s.displayName}
                      {s.grade ? ` (${s.grade})` : ''}
                    </label>
                  ))}
                  {cls.students.length === 0 && (
                    <span className="muted small">이 반에 등록된 학생이 없습니다.</span>
                  )}
                </div>
              </div>
            )}
            <button
              className="primary"
              type="submit"
              disabled={busy || !form.classId || picked.size === 0}
            >
              {busy ? '만드는 중…' : '수업 만들기'}
            </button>
          </form>
        </section>
      )}

      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {sessions === null && !error && <p className="muted">불러오는 중…</p>}
      {sessions && sessions.length === 0 && (
        <section className="panel">
          <p className="muted">수업이 없습니다. ‘수업 만들기’로 오늘 수업을 만드세요.</p>
        </section>
      )}
      {groups
        .filter((g) => g.items.length > 0)
        .map((g) => (
          <section className="panel" key={g.title}>
            <h2>{g.title}</h2>
            <table className="table sessions">
              <thead>
                <tr>
                  <th>날짜</th>
                  <th>시간</th>
                  <th>반</th>
                  <th>담당</th>
                  <th>학생</th>
                  <th>계획 게시</th>
                  <th>상태</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {g.items.map((s) => (
                  <tr key={s.id}>
                    <td>{s.localDate}</td>
                    <td>
                      {new Date(s.startsAt).toLocaleTimeString('ko-KR', {
                        hour: '2-digit',
                        minute: '2-digit',
                      })}{' '}
                      · {s.durationMinutes}분
                    </td>
                    <td>{s.className}</td>
                    <td>{s.teacherName}</td>
                    <td>{s.studentCount}명</td>
                    <td>
                      <span
                        className={`badge ${
                          s.publishedPlanCount === s.studentCount && s.studentCount > 0
                            ? 'ok'
                            : s.publishedPlanCount > 0
                              ? 'warn'
                              : ''
                        }`}
                      >
                        {s.publishedPlanCount}/{s.studentCount}
                      </span>
                    </td>
                    <td>
                      <span className={`badge ${s.status === 'LIVE' ? 'ok' : ''}`}>
                        {STATUS_LABEL[s.status] ?? s.status}
                      </span>
                    </td>
                    <td>
                      <Link className="btn" to={`/teacher/sessions/${s.id}`}>
                        계획 열기
                      </Link>{' '}
                      <Link className="btn" to={`/teacher/sessions/${s.id}/live`}>
                        라이브
                      </Link>{' '}
                      <Link className="btn" to={`/teacher/sessions/${s.id}/report`}>
                        기록
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        ))}
    </>
  );
}
