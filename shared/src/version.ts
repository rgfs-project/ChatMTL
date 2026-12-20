/**
 * Single source of truth for the application version exposed by
 * GET /api/health. version.test.ts asserts it stays in sync with
 * package.json so the two can never drift apart.
 */
export const APP_VERSION = '0.1.0';
