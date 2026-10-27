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

export type Principal =
  | {
      kind: 'MEMBER';
      academyId: string;
      membershipId: string;
      role: 'DIRECTOR' | 'TEACHER';
      displayName: string;
      email: string;
    }
  | { kind: 'STUDENT'; academyId: string; studentId: string; displayName: string };

interface AuthState {
  principal: Principal | null;
  loading: boolean;
  login: (email: string, password: string, academyId?: string) => Promise<Principal>;
  redeemStudent: (token: string) => Promise<Principal>;
  logout: () => Promise<void>;
}

const Ctx = createContext<AuthState | null>(null);

function deviceId(): string {
  try {
    const k = 'chakchak.deviceId';
    let v = localStorage.getItem(k);
    if (!v) {
      v = crypto.randomUUID();
      localStorage.setItem(k, v);
    }
    return v;
  } catch {
    return 'unknown-device';
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [principal, setPrincipal] = useState<Principal | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    api<{ principal: Principal }>('GET', '/auth/me')
      .then((r) => alive && setPrincipal(r.principal))
      .catch((e) => {
        if (alive && !(e instanceof ApiError && e.status === 401)) console.warn('auth/me 실패', e);
      })
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, []);

  const login = useCallback(async (email: string, password: string, academyId?: string) => {
    const r = await api<{ principal: Principal }>('POST', '/auth/login', {
      email,
      password,
      academyId,
    });
    setPrincipal(r.principal);
    return r.principal;
  }, []);

  const redeemStudent = useCallback(async (token: string) => {
    const r = await api<{ principal: Principal }>('POST', '/student-access/redeem', {
      token: token.trim(),
      deviceId: deviceId(),
    });
    setPrincipal(r.principal);
    return r.principal;
  }, []);

  const logout = useCallback(async () => {
    await api('POST', '/auth/logout');
    setPrincipal(null);
  }, []);

  const value = useMemo(
    () => ({ principal, loading, login, redeemStudent, logout }),
    [principal, loading, login, redeemStudent, logout],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth(): AuthState {
  const v = useContext(Ctx);
  if (!v) throw new Error('AuthProvider 밖에서 useAuth를 호출했습니다.');
  return v;
}
