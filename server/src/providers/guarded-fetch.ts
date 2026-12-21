import http, { type IncomingMessage, type RequestOptions } from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';

import { ErrorCode } from '@shared/errors';

import { ProviderError } from './errors';
import {
  resolveProviderAddresses,
  type DnsAddress,
  type ProviderDnsResolver,
  type SsrfPolicy,
  DEFAULT_SSRF_POLICY,
} from './ssrf';

export interface GuardedFetchOptions {
  policy?: SsrfPolicy;
  resolveDns?: ProviderDnsResolver;
}

function abortError(): Error {
  const error = new Error('The provider request was aborted');
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal: AbortSignal | null | undefined): void {
  if (signal?.aborted === true) throw abortError();
}

async function abortable<T>(promise: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  throwIfAborted(signal);
  if (signal === undefined || signal === null) return promise;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(abortError());
    signal.addEventListener('abort', abort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', abort);
        reject(error instanceof Error ? error : new Error('DNS resolution failed'));
      },
    );
  });
}

type ProviderFetchInput = string | Request | URL;

function headersFrom(input: ProviderFetchInput, init?: RequestInit): Headers {
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  new Headers(init?.headers).forEach((value, key) => headers.set(key, value));
  // The URL, never a caller-provided Host header, determines the virtual host.
  headers.delete('host');
  return headers;
}

async function requestBody(init?: RequestInit): Promise<string | Uint8Array | undefined> {
  const body = init?.body;
  if (body === null || body === undefined) return undefined;
  if (typeof body === 'string') return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    return new Uint8Array(await body.arrayBuffer());
  }
  // ChatDS only sends a serialized JSON string. Refuse unrelated streaming
  // body types rather than silently buffering an unbounded caller stream.
  throw new ProviderError(ErrorCode.PROVIDER_ERROR);
}

function nodeHeaders(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  headers.forEach((value, key) => {
    result[key] = value;
  });
  return result;
}

function responseHeaders(response: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(response.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else if (value !== undefined) {
      headers.set(key, value);
    }
  }
  return headers;
}

function pinnedLookup(pin: DnsAddress): NonNullable<RequestOptions['lookup']> {
  return ((
    _hostname: string,
    options: { all?: boolean } | ((...args: unknown[]) => void),
    callback?: unknown,
  ) => {
    const done = typeof options === 'function' ? options : callback;
    if (typeof done !== 'function') return;
    if (typeof options === 'object' && options.all === true) {
      done(null, [{ address: pin.address, family: pin.family }]);
    } else {
      done(null, pin.address, pin.family);
    }
  }) as NonNullable<RequestOptions['lookup']>;
}

/**
 * Fetch-shaped adapter for the existing bounded provider readers. Every call
 * performs fresh DNS validation and uses a new, explicitly pinned socket.
 * Redirect responses are rejected and no Location target is ever requested.
 */
export function createGuardedFetch(options: GuardedFetchOptions = {}): typeof fetch {
  const policy = options.policy ?? DEFAULT_SSRF_POLICY;
  const resolver = options.resolveDns;

  return (async (input: ProviderFetchInput, init?: RequestInit): Promise<Response> => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      throw new ProviderError(ErrorCode.ENDPOINT_NOT_ALLOWED);
    }
    throwIfAborted(init?.signal);
    const resolution = resolver
      ? resolveProviderAddresses(url, policy, resolver)
      : resolveProviderAddresses(url, policy);
    const addresses = await abortable(resolution, init?.signal);
    const pin = addresses[0];
    if (pin === undefined) throw new ProviderError(ErrorCode.PROVIDER_UNAVAILABLE);
    throwIfAborted(init?.signal);

    const headers = headersFrom(input, init);
    const body = await requestBody(init);
    if (body !== undefined && !headers.has('content-length')) {
      headers.set(
        'content-length',
        String(typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength),
      );
    }
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    const transport = url.protocol === 'https:' ? https : http;
    const hostname = url.hostname.replace(/^\[|\]$/g, '');

    return new Promise<Response>((resolve, reject) => {
      let settled = false;
      let incoming: IncomingMessage | null = null;
      const signal = init?.signal;
      const abort = () => {
        const error = abortError();
        request.destroy(error);
        incoming?.destroy(error);
      };
      const cleanup = () => signal?.removeEventListener('abort', abort);
      const fail = (error: unknown) => {
        if (!settled) {
          settled = true;
          cleanup();
          reject(
            error instanceof Error ? error : new ProviderError(ErrorCode.PROVIDER_UNAVAILABLE),
          );
        } else {
          incoming?.destroy(error instanceof Error ? error : undefined);
        }
      };

      const request = transport.request(
        url,
        {
          method,
          headers: nodeHeaders(headers),
          agent: false,
          lookup: pinnedLookup(pin),
          servername: hostname,
          // Node's native signal handling is supplemented below so aborts
          // after response headers also destroy the streaming body.
          signal: signal ?? undefined,
        },
        (response) => {
          incoming = response;
          response.once('close', cleanup);
          if (
            response.statusCode !== undefined &&
            response.statusCode >= 300 &&
            response.statusCode < 400
          ) {
            response.resume();
            fail(new ProviderError(ErrorCode.PROVIDER_ERROR));
            return;
          }
          try {
            const status = response.statusCode ?? 502;
            const nullBody =
              status === 204 || status === 205 || status === 304 || method === 'HEAD';
            const webBody = nullBody
              ? null
              : (Readable.toWeb(response) as ReadableStream<Uint8Array>);
            const result = new Response(webBody, {
              status,
              headers: responseHeaders(response),
            });
            settled = true;
            resolve(result);
          } catch (error) {
            response.destroy();
            fail(error);
          }
        },
      );
      request.once('error', fail);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted === true) abort();
      try {
        if (body === undefined) request.end();
        else request.end(body);
      } catch (error) {
        request.destroy(error instanceof Error ? error : undefined);
      }
    });
  }) as typeof fetch;
}
