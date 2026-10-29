import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { api, ApiError } from '../api/client';
import { realtime } from '../realtime/client';

export type Principal =
  | {
      kind: 'MEMBER';
      academyId: string;
      membershipId: string;
      role: 'DIRECTOR' | 'TEACHER';
      displayName: string;
      email: string;
    }
  /** 기기 계정으로 로그인했지만 학생이 할당되지 않은 태블릿 (대기 화면) */
  | { kind: 'DEVICE'; academyId: string; deviceId: string; deviceName: string }
  /** 강사가 학생을 인(할당)한 태블릿 */
  | {
      kind: 'STUDENT';
      academyId: string;
      deviceId: string;
      deviceName: string;
      studentId: string;
      displayName: string;
    };

interface AuthState {
  principal: Principal | null;
  loading: boolean;
  login: (email: string, password: string, academyId?: string) => Promise<Principal>;
  deviceLogin: (loginId: string, password: string) => Promise<Principal>;
  logout: () => Promise<void>;
  /** 서버의 현재 principal을 다시 읽는다. 태블릿은 주기적으로 호출해 학생 인/아웃을 반영한다. */
  refresh: () => Promise<Principal | null>;
}

const Ctx = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [principal, setPrincipal] = useState<Principal | null>(null);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    try {
      const r = await api<{ principal: Principal }>('GET', '/auth/me');
      setPrincipal(r.principal);
      return r.principal;
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        setPrincipal(null);
        return null;
      }
      throw e;
    }
  }, []);

  useEffect(() => {
    let alive = true;
    refresh()
      .catch((e) => alive && console.warn('auth/me 실패', e))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [refresh]);

  const login = useCallback(async (email: string, password: string, academyId?: string) => {
    const r = await api<{ principal: Principal }>('POST', '/auth/login', {
      email,
      password,
      academyId,
    });
    setPrincipal(r.principal);
    realtime.reconnectNow();
    return r.principal;
  }, []);

  const deviceLogin = useCallback(async (loginId: string, password: string) => {
    const r = await api<{ principal: Principal }>('POST', '/auth/device-login', {
      loginId: loginId.trim(),
      password,
    });
    setPrincipal(r.principal);
    realtime.reconnectNow();
    return r.principal;
  }, []);

  const logout = useCallback(async () => {
    realtime.disconnect();
    await api('POST', '/auth/logout');
    setPrincipal(null);
  }, []);

  const value = useMemo(
    () => ({ principal, loading, login, deviceLogin, logout, refresh }),
    [principal, loading, login, deviceLogin, logout, refresh],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth(): AuthState {
  const v = useContext(Ctx);
  if (!v) throw new Error('AuthProvider 밖에서 useAuth를 호출했습니다.');
  return v;
}
