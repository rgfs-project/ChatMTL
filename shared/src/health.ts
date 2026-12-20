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
