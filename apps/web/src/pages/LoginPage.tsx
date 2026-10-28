import { useState, type FormEvent } from 'react';
import { Navigate, useNavigate } from 'react-router';
import { useAuth } from '../auth/AuthProvider';
import { ApiError } from '../api/client';
import { homeFor } from './routes';

/** 강사·원장 로그인과 태블릿 기기 로그인. 학생 로그인은 없다(ADR-006). */
export function LoginPage() {
  const { principal, login, deviceLogin } = useAuth();
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [deviceId, setDeviceId] = useState('');
  const [devicePassword, setDevicePassword] = useState('');
  const [busy, setBusy] = useState<'member' | 'device' | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (principal) return <Navigate to={homeFor(principal)} replace />;

  async function run(kind: 'member' | 'device', fn: () => Promise<unknown>) {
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
  const onDevice = (ev: FormEvent) => {
    ev.preventDefault();
    void run('device', () => deviceLogin(deviceId, devicePassword));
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
        <h1>태블릿 로그인</h1>
        <p className="muted">
          태블릿마다 발급된 기기 계정으로 로그인합니다. 학생은 로그인하지 않으며, 선생님이 PC에서 이
          태블릿에 학생을 지정하면 수업 화면이 열립니다.
        </p>
        <form onSubmit={onDevice}>
          <input
            placeholder="기기 아이디 (예: tablet-1)"
            value={deviceId}
            onChange={(e) => setDeviceId(e.target.value)}
            required
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            autoComplete="username"
          />
          <input
            type="password"
            placeholder="기기 비밀번호"
            autoComplete="current-password"
            value={devicePassword}
            onChange={(e) => setDevicePassword(e.target.value)}
            required
          />
          <button className="primary" type="submit" disabled={busy !== null}>
            {busy === 'device' ? '확인 중…' : '이 태블릿 로그인'}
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
