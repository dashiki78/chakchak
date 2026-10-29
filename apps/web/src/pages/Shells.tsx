import { useEffect } from 'react';
import { NavLink, Navigate, Outlet } from 'react-router';
import { useAuth, type Principal } from '../auth/AuthProvider';
import { realtime, useRealtimeChannel, useRealtimeState } from '../realtime/client';

const DEVICE_POLL_MS = 15_000; // 실시간 알림이 주, 폴링은 보조

function Gate({
  allow,
  children,
}: {
  allow: (p: Principal) => boolean;
  children: React.ReactNode;
}) {
  const { principal, loading } = useAuth();
  if (loading)
    return (
      <p className="muted" style={{ padding: 24 }}>
        확인 중…
      </p>
    );
  if (!principal) return <Navigate to="/login" replace />;
  if (!allow(principal)) return <Navigate to="/login" replace />;
  return <>{children}</>;
}

export function MemberShell() {
  const { principal, logout } = useAuth();
  return (
    <Gate allow={(p) => p.kind === 'MEMBER'}>
      <div className="shell">
        <aside>
          <div className="brand">
            <span className="mark">착</span>
            <span>
              착착<small>CHAKCHAK</small>
            </span>
          </div>
          <nav>
            {principal?.kind === 'MEMBER' && principal.role === 'DIRECTOR' && (
              <NavLink to="/director/live">원장 관제</NavLink>
            )}
            <NavLink to="/teacher/sessions">오늘 수업 · 계획</NavLink>
            <NavLink to="/teacher/devices">태블릿 · 학생 인/아웃</NavLink>
            <NavLink to="/teacher/materials">PDF 교재함</NavLink>
            <NavLink to="/teacher/blocks">블록 보관함</NavLink>
          </nav>
          <div className="who">
            {principal?.kind === 'MEMBER' ? principal.displayName : ''}
            <br />
            <button onClick={() => void logout()}>로그아웃</button>
          </div>
        </aside>
        <main>
          <Outlet />
        </main>
      </div>
    </Gate>
  );
}

/**
 * 태블릿 셸. 기기 계정 세션이 있으면 들어온다. 몇 초마다 서버의 현재 할당을 확인해
 * 학생 인(STUDENT) ↔ 아웃(DEVICE)을 화면에 반영한다. 학생은 로그아웃 버튼이 없다.
 */
export function StudentShell() {
  const { principal, refresh, logout } = useAuth();
  const rtState = useRealtimeState();
  const deviceId = principal && principal.kind !== 'MEMBER' ? principal.deviceId : null;
  useEffect(() => {
    if (deviceId) realtime.connect();
    const t = window.setInterval(() => {
      void refresh().catch(() => undefined);
    }, DEVICE_POLL_MS);
    return () => window.clearInterval(t);
  }, [refresh, deviceId]);
  // 강사가 인/아웃하면 서버가 이 기기의 연결을 끊고 알린다 → 다시 붙으면서 principal을 새로 읽는다
  useRealtimeChannel(
    deviceId ? `device:${deviceId}` : null,
    () => void refresh().catch(() => undefined),
  );
  useEffect(() => {
    if (rtState === 'OPEN') void refresh().catch(() => undefined);
  }, [rtState, refresh]);
  const rtBadge = (
    <span
      className={`badge ${rtState === 'OPEN' ? 'ok' : 'warn'}`}
      data-rt={rtState}
      title="실시간 연결 상태"
    >
      {rtState === 'OPEN' ? '연결됨' : rtState === 'CONNECTING' ? '연결 중…' : '연결 끊김'}
    </span>
  );
  return (
    <Gate allow={(p) => p.kind === 'STUDENT' || p.kind === 'DEVICE'}>
      {principal?.kind === 'DEVICE' ? (
        <div className="student-shell waiting">
          <div className="topbar">
            <span className="muted small">{principal.deviceName}</span>
            {rtBadge}
          </div>
          <section className="panel waiting-panel">
            <div className="brand" style={{ justifyContent: 'center' }}>
              <span className="mark">착</span>
              <span>
                착착<small>CHAKCHAK</small>
              </span>
            </div>
            <h1>{principal.deviceName}</h1>
            <p className="muted">
              선생님이 이 태블릿에 학생을 지정하면 수업 화면이 자동으로 열립니다.
            </p>
            <p className="muted small">
              기기 계정으로 로그인되어 있습니다. 이 화면은 그대로 두세요.
            </p>
            <button className="small-link" onClick={() => void logout()}>
              이 태블릿 로그아웃
            </button>
          </section>
        </div>
      ) : (
        <div className="student-shell">
          <div className="topbar">
            <strong>{principal?.kind === 'STUDENT' ? principal.displayName : ''}</strong>
            <span className="row">
              <span className="muted small">
                {principal?.kind === 'STUDENT' ? principal.deviceName : ''}
              </span>
              {rtBadge}
            </span>
          </div>
          <Outlet />
        </div>
      )}
    </Gate>
  );
}

export function Placeholder({ title, note }: { title: string; note: string }) {
  return (
    <>
      <div className="topbar">
        <h1>{title}</h1>
      </div>
      <section className="panel">
        <p className="muted">{note}</p>
      </section>
    </>
  );
}
