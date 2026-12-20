import type { ApiErrorBody } from '@shared/errors';
import type { ConversationDetail, ConversationListResponse } from '@shared/conversation';
import { isConversationDetail, isConversationListResponse } from '@shared/conversation-guards';

import { apiFetch } from './fetch';
import { isAbortError } from './health';
import {
  GenerationHttpError,
  GenerationNetworkError,
  GenerationResponseError,
} from './generations';

async function responseJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new GenerationResponseError();
  }
}

async function errorFromResponse(response: Response): Promise<GenerationHttpError> {
  let message = `The server returned HTTP ${response.status}.`;
  let code: string | null = null;
  let details: Record<string, unknown> | null = null;
  try {
    const body = (await response.json()) as ApiErrorBody;
    if (typeof body.error?.message === 'string') message = body.error.message;
    if (typeof body.error?.code === 'string') code = body.error.code;
    if (typeof body.error?.details === 'object' && body.error.details !== null) {
      details = body.error.details;
    }
  } catch {
    // Keep the safe status-based message for a non-JSON error response.
  }
  return new GenerationHttpError(response.status, message, code, details);
}

async function request(url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
  try {
    return await apiFetch(url, { ...init, signal });
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw new GenerationNetworkError();
  }
}

const jsonHeaders = { Accept: 'application/json', 'Content-Type': 'application/json' };

export async function listConversations(signal?: AbortSignal): Promise<ConversationListResponse> {
  const response = await request(
    '/api/conversations',
    { headers: { Accept: 'application/json' } },
    signal,
  );
  if (!response.ok) throw await errorFromResponse(response);
  const body = await responseJson(response);
  if (!isConversationListResponse(body)) throw new GenerationResponseError();
  return body;
}

export async function createConversation(signal?: AbortSignal): Promise<ConversationDetail> {
  const response = await request(
    '/api/conversations',
    { method: 'POST', headers: jsonHeaders, body: '{}' },
    signal,
  );
  if (!response.ok) throw await errorFromResponse(response);
  const body = await responseJson(response);
  if (!isConversationDetail(body)) throw new GenerationResponseError();
  return body;
}

export async function getConversation(
  id: string,
  signal?: AbortSignal,
): Promise<ConversationDetail> {
  const response = await request(
    `/api/conversations/${encodeURIComponent(id)}`,
    { headers: { Accept: 'application/json' } },
    signal,
  );
  if (!response.ok) throw await errorFromResponse(response);
  const body = await responseJson(response);
  if (!isConversationDetail(body)) throw new GenerationResponseError();
  return body;
}

export async function renameConversation(
  id: string,
  title: string,
  signal?: AbortSignal,
): Promise<ConversationDetail> {
  const response = await request(
    `/api/conversations/${encodeURIComponent(id)}`,
    { method: 'PATCH', headers: jsonHeaders, body: JSON.stringify({ title }) },
    signal,
  );
  if (!response.ok) throw await errorFromResponse(response);
  const body = await responseJson(response);
  if (!isConversationDetail(body)) throw new GenerationResponseError();
  return body;
}

export async function deleteConversation(id: string, signal?: AbortSignal): Promise<void> {
  const response = await request(
    `/api/conversations/${encodeURIComponent(id)}`,
    { method: 'DELETE', headers: { Accept: 'application/json' } },
    signal,
  );
  if (!response.ok) throw await errorFromResponse(response);
}
