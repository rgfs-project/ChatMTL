import type { ApiErrorBody } from '@shared/errors';
import {
  isGenerationCreated,
  isGenerationDelta,
  isGenerationSnapshot,
  isModelsResponse,
  isPersistentGenerationCreated,
  isProviderModelsResponse,
  type GenerationCreated,
  type GenerationDelta,
  type GenerationMessage,
  type GenerationSnapshot,
  type ModelsResponse,
  type PersistentGenerationCreated,
  type ProviderModelsResponse,
} from '@shared/generation';

import { apiFetch } from './fetch';
import { isAbortError } from './health';

export class GenerationHttpError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly details: Record<string, unknown> | null;

  constructor(
    status: number,
    message: string,
    code: string | null = null,
    details: Record<string, unknown> | null = null,
  ) {
    super(message);
    this.name = 'GenerationHttpError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export class GenerationNetworkError extends Error {
  constructor() {
    super('Network request failed');
    this.name = 'GenerationNetworkError';
  }
}

export class GenerationResponseError extends Error {
  constructor() {
    super('Invalid generation response');
    this.name = 'GenerationResponseError';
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
    // Keep the status-based safe message for a non-JSON error response.
  }
  return new GenerationHttpError(response.status, message, code, details);
}

async function responseJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new GenerationResponseError();
  }
}

async function fetchJson(url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
  try {
    return await apiFetch(url, { ...init, signal });
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw new GenerationNetworkError();
  }
}

export async function fetchModelCatalog(
  signal?: AbortSignal,
): Promise<ModelsResponse | ProviderModelsResponse> {
  const response = await fetchJson(
    '/api/models',
    { headers: { Accept: 'application/json' } },
    signal,
  );
  if (!response.ok) throw await errorFromResponse(response);
  const body = await responseJson(response);
  if (!isModelsResponse(body) && !isProviderModelsResponse(body)) {
    throw new GenerationResponseError();
  }
  return body;
}

/** Retained flat Phase 2 API; the active conversation UI uses fetchModelCatalog. */
export async function fetchModels(signal?: AbortSignal): Promise<ModelsResponse> {
  const body = await fetchModelCatalog(signal);
  if (!isModelsResponse(body)) throw new GenerationResponseError();
  return body;
}

export async function startGeneration(
  model: string,
  messages: readonly GenerationMessage[],
  signal?: AbortSignal,
): Promise<GenerationCreated> {
  const response = await fetchJson(
    '/api/generations',
    {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: messages.map((message) => ({ role: message.role, content: message.content })),
      }),
    },
    signal,
  );
  if (!response.ok) throw await errorFromResponse(response);
  const body = await responseJson(response);
  if (!isGenerationCreated(body)) throw new GenerationResponseError();
  return body;
}

export async function startPersistentGeneration(
  conversationId: string,
  model: string,
  content: string,
  signal?: AbortSignal,
  providerId?: string,
): Promise<PersistentGenerationCreated> {
  const response = await fetchJson(
    '/api/generations',
    {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        conversationId,
        model,
        content,
        ...(providerId !== undefined ? { providerId } : {}),
      }),
    },
    signal,
  );
  if (!response.ok) throw await errorFromResponse(response);
  const body = await responseJson(response);
  if (!isPersistentGenerationCreated(body)) throw new GenerationResponseError();
  return body;
}

export function startProviderGeneration(
  conversationId: string,
  providerId: string | undefined,
  model: string,
  content: string,
  signal?: AbortSignal,
): Promise<PersistentGenerationCreated> {
  return startPersistentGeneration(conversationId, model, content, signal, providerId);
}

export const startConversationGeneration = startPersistentGeneration;

export async function fetchGeneration(
  generationId: string,
  signal?: AbortSignal,
): Promise<GenerationSnapshot> {
  const response = await fetchJson(
    `/api/generations/${encodeURIComponent(generationId)}`,
    { headers: { Accept: 'application/json' } },
    signal,
  );
  if (!response.ok) throw await errorFromResponse(response);
  const body = await responseJson(response);
  if (!isGenerationSnapshot(body)) throw new GenerationResponseError();
  return body;
}

export async function cancelGeneration(
  generationId: string,
  signal?: AbortSignal,
): Promise<GenerationSnapshot> {
  const response = await fetchJson(
    `/api/generations/${encodeURIComponent(generationId)}/cancel`,
    {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: '{}',
    },
    signal,
  );
  if (!response.ok) throw await errorFromResponse(response);
  const body = await responseJson(response);
  if (!isGenerationSnapshot(body)) throw new GenerationResponseError();
  return body;
}

export function generationStreamUrl(generationId: string): string {
  return `/api/generations/${encodeURIComponent(generationId)}/stream`;
}

export function parseSnapshotData(data: string): GenerationSnapshot {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    throw new GenerationResponseError();
  }
  if (!isGenerationSnapshot(value)) throw new GenerationResponseError();
  return value;
}

export function parseDeltaData(data: string): GenerationDelta {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    throw new GenerationResponseError();
  }
  if (!isGenerationDelta(value)) throw new GenerationResponseError();
  return value;
}
