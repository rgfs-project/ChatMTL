export const UNAUTHENTICATED_EVENT = 'chatds:unauthenticated';

let sessionCsrfToken: string | null = null;

export function setSessionCsrfToken(token: string | null): void {
  sessionCsrfToken = token;
}

function copyHeaders(init: HeadersInit | undefined): Record<string, string> {
  if (init === undefined) return {};
  if (Array.isArray(init)) return Object.fromEntries(init);
  if (init instanceof Headers) return Object.fromEntries(init.entries());
  return { ...init };
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  return Object.keys(headers).some((key) => key.toLowerCase() === name.toLowerCase());
}

function isPublicAuthRequest(input: RequestInfo | URL): boolean {
  const url = String(input);
  return ['/api/auth/login', '/api/auth/register', '/api/auth/session'].some((path) =>
    url.startsWith(path),
  );
}

/** One shared same-origin fetch wrapper for every JSON API module. */
export async function apiFetch(
  input: RequestInfo | URL,
  init: RequestInit = {},
): Promise<Response> {
  const method = (init.method ?? 'GET').toUpperCase();
  const headers = copyHeaders(init.headers);
  if (
    !['GET', 'HEAD', 'OPTIONS'].includes(method) &&
    sessionCsrfToken !== null &&
    !hasHeader(headers, 'X-CSRF-Token')
  ) {
    headers['X-CSRF-Token'] = sessionCsrfToken;
  }
  const response = await fetch(input, {
    ...init,
    headers,
    credentials: init.credentials ?? 'same-origin',
  });
  if (response.status === 401 && !isPublicAuthRequest(input)) {
    sessionCsrfToken = null;
    if (typeof window !== 'undefined') window.dispatchEvent(new Event(UNAUTHENTICATED_EVENT));
  }
  return response;
}
