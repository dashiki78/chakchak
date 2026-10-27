import { useState, type FormEvent } from 'react';
import { Navigate, useNavigate } from 'react-router';
import { useAuth } from '../auth/AuthProvider';
import { ApiError } from '../api/client';
import { homeFor } from './routes';

export function LoginPage() {
  const { principal, login, redeemStudent } = useAuth();
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState<'member' | 'student' | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (principal) return <Navigate to={homeFor(principal)} replace />;

  async function run(kind: 'member' | 'student', fn: () => Promise<unknown>) {
    setBusy(kind);
    setError(null);
    try {
      const p = await fn();
      navigate(homeFor(p as Parameters<typeof homeFor>[0]), { replace: true });
    } catch (e) {
      setError(e instanceof ApiError || e instanceof Error ? e.message : '로그인에 실패했습니다.');
    } finally {
      setBusy(null);
    }
  }

  const onMember = (ev: FormEvent) => {
    ev.preventDefault();
    void run('member', () => login(email, password));
  };
  const onStudent = (ev: FormEvent) => {
    ev.preventDefault();
    void run('student', () => redeemStudent(token));
  };

  return (
    <div className="login">
      <div className="brand">
        <span className="mark">착</span>
        <span>
          착착<small>CHAKCHAK</small>
        </span>
      </div>
      <section className="panel">
        <h1>강사·원장 로그인</h1>
        <form onSubmit={onMember}>
          <input
            type="email"
            placeholder="이메일"
            autoComplete="username"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
          />
          <input
            type="password"
            placeholder="비밀번호"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
          <button className="primary" type="submit" disabled={busy !== null}>
            {busy === 'member' ? '확인 중…' : '로그인'}
          </button>
        </form>
      </section>
      <section className="panel">
        <h1>학생 입장</h1>
        <p className="muted">선생님이 발급한 입장 코드를 입력하세요.</p>
        <form onSubmit={onStudent}>
          <input
            placeholder="입장 코드"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            required
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
          />
          <button className="primary" type="submit" disabled={busy !== null}>
            {busy === 'student' ? '확인 중…' : '입장'}
          </button>
        </form>
      </section>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
