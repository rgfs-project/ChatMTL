import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';

import type { AuthState, PublicUser, RegistrationMode, SessionResponse } from '@shared/auth';

import {
  changePassword as changePasswordRequest,
  fetchSession,
  login as loginRequest,
  logout as logoutRequest,
  register as registerRequest,
} from '../api/auth';
import { setSessionCsrfToken, UNAUTHENTICATED_EVENT } from '../api/fetch';
import { AuthContext, type AuthContextValue } from './context';

export default function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>('unknown');
  const [user, setUser] = useState<PublicUser | null>(null);
  const [registrationMode, setRegistrationMode] = useState<RegistrationMode>('closed');

  const applySession = useCallback((session: SessionResponse) => {
    setSessionCsrfToken(session.csrfToken);
    setRegistrationMode(session.registrationMode);
    setUser(session.user);
    setState(session.state);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    void (async () => {
      try {
        const session = await fetchSession(controller.signal);
        if (active) applySession(session);
      } catch {
        if (active) {
          setSessionCsrfToken(null);
          setUser(null);
          setRegistrationMode('closed');
          setState('unauthenticated');
        }
      }
    })();
    return () => {
      active = false;
      controller.abort();
    };
  }, [applySession]);

  useEffect(() => {
    const handleUnauthenticated = () => {
      setSessionCsrfToken(null);
      setUser(null);
      setState('unauthenticated');
    };
    window.addEventListener(UNAUTHENTICATED_EVENT, handleUnauthenticated);
    return () => window.removeEventListener(UNAUTHENTICATED_EVENT, handleUnauthenticated);
  }, []);

  const login = useCallback(
    async (username: string, password: string) => {
      applySession(await loginRequest(username, password));
    },
    [applySession],
  );

  const register = useCallback(async (username: string, password: string) => {
    const response = await registerRequest(username, password);
    setSessionCsrfToken(null);
    setUser(null);
    setRegistrationMode(response.registrationMode);
    setState('unauthenticated');
  }, []);

  const logout = useCallback(async () => {
    await logoutRequest();
    setSessionCsrfToken(null);
    setUser(null);
    setState('unauthenticated');
  }, []);

  const changePassword = useCallback(
    async (currentPassword: string, newPassword: string) => {
      applySession(await changePasswordRequest(currentPassword, newPassword));
    },
    [applySession],
  );

  const value = useMemo<AuthContextValue>(
    () => ({
      state,
      user,
      registrationMode,
      login,
      register,
      logout,
      changePassword,
    }),
    [state, user, registrationMode, login, register, logout, changePassword],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
