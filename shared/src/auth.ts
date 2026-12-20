export const RegistrationMode = {
  CLOSED: 'closed',
  OPEN: 'open',
} as const;

export type RegistrationMode = (typeof RegistrationMode)[keyof typeof RegistrationMode];
export type UserRole = 'user' | 'admin';
export type UserStatus = 'active' | 'disabled';
export type AuthState = 'unknown' | 'authenticated' | 'unauthenticated';

/** Usernames are canonicalized to lowercase before validation and lookup. */
export function normalizeUsername(value: string): string {
  return value.toLowerCase();
}

export function isValidUsername(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 3 &&
    value.length <= 32 &&
    /^[a-z0-9_.-]+$/.test(normalizeUsername(value))
  );
}

export function isCanonicalUsername(value: unknown): value is string {
  return isValidUsername(value) && value === normalizeUsername(value);
}

/** Phase 4 deliberately adds no unrequested password-composition rules. */
export function isValidPassword(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 128;
}

/** Explicit account DTO; passwordHash and other internal fields never enter it. */
export interface PublicUser {
  id: string;
  username: string;
  role: UserRole;
  status: UserStatus;
  createdAt: string;
  updatedAt: string;
}

export interface AuthenticatedSession {
  state: 'authenticated';
  user: PublicUser;
  csrfToken: string;
  registrationMode: RegistrationMode;
}

export interface UnauthenticatedSession {
  state: 'unauthenticated';
  user: null;
  csrfToken: null;
  registrationMode: RegistrationMode;
}

export type SessionResponse = AuthenticatedSession | UnauthenticatedSession;

export interface RegisterResponse {
  user: PublicUser;
  registrationMode: 'open';
}

export function createPublicUser(input: {
  id: string;
  username: string;
  role: UserRole;
  status: UserStatus;
  createdAt: string;
  updatedAt: string;
}): PublicUser {
  return {
    id: input.id,
    username: input.username,
    role: input.role,
    status: input.status,
    createdAt: input.createdAt,
    updatedAt: input.updatedAt,
  };
}

export function createAuthenticatedSession(input: {
  user: PublicUser;
  csrfToken: string;
  registrationMode: RegistrationMode;
}): AuthenticatedSession {
  return {
    state: 'authenticated',
    user: createPublicUser(input.user),
    csrfToken: input.csrfToken,
    registrationMode: input.registrationMode,
  };
}

export function createUnauthenticatedSession(
  registrationMode: RegistrationMode,
): UnauthenticatedSession {
  return { state: 'unauthenticated', user: null, csrfToken: null, registrationMode };
}

export function createRegisterResponse(user: PublicUser): RegisterResponse {
  return { user: createPublicUser(user), registrationMode: 'open' };
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).sort().join(',') === [...keys].sort().join(',');
}

export function isPublicUser(value: unknown): value is PublicUser {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    exactKeys(record, ['id', 'username', 'role', 'status', 'createdAt', 'updatedAt']) &&
    typeof record.id === 'string' &&
    isCanonicalUsername(record.username) &&
    (record.role === 'user' || record.role === 'admin') &&
    (record.status === 'active' || record.status === 'disabled') &&
    typeof record.createdAt === 'string' &&
    typeof record.updatedAt === 'string'
  );
}

export function isSessionResponse(value: unknown): value is SessionResponse {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (
    !exactKeys(record, ['state', 'user', 'csrfToken', 'registrationMode']) ||
    (record.registrationMode !== 'closed' && record.registrationMode !== 'open')
  ) {
    return false;
  }
  if (record.state === 'unauthenticated') {
    return record.user === null && record.csrfToken === null;
  }
  return (
    record.state === 'authenticated' &&
    isPublicUser(record.user) &&
    typeof record.csrfToken === 'string' &&
    record.csrfToken.length > 0
  );
}

export function isRegisterResponse(value: unknown): value is RegisterResponse {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    exactKeys(record, ['user', 'registrationMode']) &&
    record.registrationMode === 'open' &&
    isPublicUser(record.user)
  );
}
