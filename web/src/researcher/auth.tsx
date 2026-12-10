import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router';
import type { User } from '@thinkaloud/shared';
import { FullPageSpinner } from '../ui/index.tsx';
import { setAuthToken } from '../lib/api.ts';
import { rApi } from './lib.ts';

interface AuthCtx {
  user: User | null;
  loading: boolean;
  login: (email: string, password: string) => Promise<User>;
  signup: (name: string, email: string, password: string) => Promise<User>;
  loginWithGoogle: (credential: string) => Promise<User>;
  logout: () => Promise<void>;
  /** The server says the session is gone: drop the user so RequireAuth sends them to sign in (and back). */
  expire: () => void;
}

const Ctx = createContext<AuthCtx | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    rApi
      .me()
      .then((r) => alive && setUser(r.user))
      .catch(() => alive && setUser(null))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, []);

  const login = useCallback(async (email: string, password: string) => {
    const { user } = await rApi.login(email, password);
    setUser(user);
    return user;
  }, []);
  const signup = useCallback(async (name: string, email: string, password: string) => {
    const { user } = await rApi.signup(name, email, password);
    setUser(user);
    return user;
  }, []);
  const loginWithGoogle = useCallback(async (credential: string) => {
    const { user } = await rApi.google(credential);
    setUser(user);
    return user;
  }, []);
  const logout = useCallback(async () => {
    await rApi.logout().catch(() => {});
    setUser(null);
  }, []);

  const expire = useCallback(() => {
    setAuthToken(null);
    setUser(null);
  }, []);

  const value = useMemo(() => ({ user, loading, login, signup, loginWithGoogle, logout, expire }), [user, loading, login, signup, loginWithGoogle, logout, expire]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth() {
  const c = useContext(Ctx);
  if (!c) throw new Error('useAuth outside AuthProvider');
  return c;
}

export function RequireAuth({ children }: { children: ReactNode }) {
  const { user, loading } = useAuth();
  const loc = useLocation();
  if (loading) return <FullPageSpinner />;
  if (!user) return <Navigate to={`/login?next=${encodeURIComponent(loc.pathname + loc.search)}`} replace />;
  return <>{children}</>;
}
