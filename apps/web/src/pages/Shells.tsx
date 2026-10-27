import { NavLink, Navigate, Outlet } from 'react-router';
import { useAuth, type Principal } from '../auth/AuthProvider';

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
            <NavLink to="/teacher/materials">PDF 교재함</NavLink>
            <NavLink to="/teacher/blocks">블록 보관함</NavLink>
          </nav>
          <div className="who">
            {principal?.displayName}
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

export function StudentShell() {
  const { principal } = useAuth();
  return (
    <Gate allow={(p) => p.kind === 'STUDENT'}>
      <div className="student-shell">
        <div className="topbar">
          <strong>{principal?.displayName}</strong>
          {/* 저장 상태 배지는 필기 문서가 열렸을 때만 표시한다(M2). ACK 전에 '서버 저장됨'을 보이지 않는다. */}
        </div>
        <Outlet />
      </div>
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
