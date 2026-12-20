import { createContext, useContext } from 'react';

import type { AuthState, PublicUser, RegistrationMode } from '@shared/auth';

export interface AuthContextValue {
  state: AuthState;
  user: PublicUser | null;
  registrationMode: RegistrationMode;
  login(username: string, password: string): Promise<void>;
  register(username: string, password: string): Promise<void>;
  logout(): Promise<void>;
  changePassword(currentPassword: string, newPassword: string): Promise<void>;
}

export const AuthContext = createContext<AuthContextValue | undefined>(undefined);

export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (value === undefined) throw new Error('useAuth must be used inside AuthProvider');
  return value;
}
