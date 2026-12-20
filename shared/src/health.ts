/**
 * DTO for GET /api/health.
 *
 * Responses are built from explicit DTOs like this one, never by spreading
 * internal records (INV-03). The health response must not expose environment
 * values, filesystem paths, or dependency versions.
 */
export interface HealthResponse {
  status: 'ok';
  version: string;
}

export function createHealthResponse(version: string): HealthResponse {
  return { status: 'ok', version };
}

/**
 * Runtime guard for JSON-shaped unknown values. The wire DTO has exactly the
 * two own enumerable fields, regardless of their order; arrays and extra
 * fields are rejected rather than being treated as healthy responses.
 */
export function isHealthResponse(value: unknown): value is HealthResponse {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }

  const candidate = value as Record<string, unknown>;
  const keys = Object.keys(candidate).sort();
  return (
    keys.length === 2 &&
    keys[0] === 'status' &&
    keys[1] === 'version' &&
    candidate.status === 'ok' &&
    typeof candidate.version === 'string'
  );
}
