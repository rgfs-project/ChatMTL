import type { ApiErrorBody } from '@shared/errors';
import {
  isRegisterResponse,
  isSessionResponse,
  type AuthenticatedSession,
  type RegisterResponse,
  type SessionResponse,
} from '@shared/auth';

import { apiFetch } from './fetch';
import { isAbortError } from './health';

export class AuthHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string | null,
  ) {
    super(message);
    this.name = 'AuthHttpError';
  }
}

export class AuthNetworkError extends Error {
  constructor() {
    super('Network request failed');
    this.name = 'AuthNetworkError';
  }
}

export class AuthResponseError extends Error {
  constructor() {
    super('Invalid authentication response');
    this.name = 'AuthResponseError';
  }
}

async function request(url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
  try {
    return await apiFetch(url, { ...init, signal });
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw new AuthNetworkError();
  }
}

async function responseJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new AuthResponseError();
  }
}

async function throwResponseError(response: Response): Promise<never> {
  let message = `The server returned HTTP ${response.status}.`;
  let code: string | null = null;
  try {
    const body = (await response.json()) as ApiErrorBody;
    if (typeof body.error?.message === 'string') message = body.error.message;
    if (typeof body.error?.code === 'string') code = body.error.code;
  } catch {
    // Keep the fixed status-based message for a non-JSON error response.
  }
  throw new AuthHttpError(response.status, message, code);
}

const jsonHeaders = { Accept: 'application/json', 'Content-Type': 'application/json' };

export async function fetchSession(signal?: AbortSignal): Promise<SessionResponse> {
  const response = await request(
    '/api/auth/session',
    { headers: { Accept: 'application/json' } },
    signal,
  );
  if (!response.ok) await throwResponseError(response);
  const body = await responseJson(response);
  if (!isSessionResponse(body)) throw new AuthResponseError();
  return body;
}

export async function login(
  username: string,
  password: string,
  signal?: AbortSignal,
): Promise<AuthenticatedSession> {
  const response = await request(
    '/api/auth/login',
    { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ username, password }) },
    signal,
  );
  if (!response.ok) await throwResponseError(response);
  const body = await responseJson(response);
  if (!isSessionResponse(body) || body.state !== 'authenticated') throw new AuthResponseError();
  return body;
}

export async function register(
  username: string,
  password: string,
  signal?: AbortSignal,
): Promise<RegisterResponse> {
  const response = await request(
    '/api/auth/register',
    { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ username, password }) },
    signal,
  );
  if (!response.ok) await throwResponseError(response);
  const body = await responseJson(response);
  if (!isRegisterResponse(body)) throw new AuthResponseError();
  return body;
}

export async function logout(signal?: AbortSignal): Promise<void> {
  const response = await request(
    '/api/auth/logout',
    { method: 'POST', headers: jsonHeaders, body: '{}' },
    signal,
  );
  if (!response.ok) await throwResponseError(response);
}

export async function changePassword(
  currentPassword: string,
  newPassword: string,
  signal?: AbortSignal,
): Promise<AuthenticatedSession> {
  const response = await request(
    '/api/auth/password',
    {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ currentPassword, newPassword }),
    },
    signal,
  );
  if (!response.ok) await throwResponseError(response);
  const body = await responseJson(response);
  if (!isSessionResponse(body) || body.state !== 'authenticated') throw new AuthResponseError();
  return body;
}
