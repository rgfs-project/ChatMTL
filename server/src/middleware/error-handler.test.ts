import express from 'express';
import supertest from 'supertest';
import { describe, expect, it } from 'vitest';

import { AppError } from '../errors/app-error';
import { createNullLogger } from '../logger';
import { createErrorHandler } from './error-handler';
import { notFoundHandler } from './not-found';

// INV-01: every API error uses the canonical error contract; unhandled errors
// become INTERNAL with no internals exposed.
function buildApp() {
  const app = express();
  app.use(express.json());

  app.get('/app-error', () => {
    throw AppError.validation('Bad input', { field: 'name' });
  });

  app.get('/sync-boom', () => {
    throw new Error('sensitive internals: /etc/passwd');
  });

  app.get('/async-boom', async () => {
    throw new Error('async sensitive internals');
  });

  app.use(notFoundHandler);
  app.use(createErrorHandler(createNullLogger()));
  return app;
}

describe('error handler (INV-01)', () => {
  it('INV-01: maps AppError to its canonical status, code, message, and details', async () => {
    const response = await supertest(buildApp()).get('/app-error');

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      error: {
        code: 'VALIDATION',
        message: 'Bad input',
        details: { field: 'name' },
      },
    });
  });

  it('INV-01: turns synchronous throws into INTERNAL without exposing internals', async () => {
    const response = await supertest(buildApp()).get('/sync-boom');

    expect(response.status).toBe(500);
    expect(response.body).toEqual({
      error: { code: 'INTERNAL', message: 'Internal server error' },
    });
    expect(JSON.stringify(response.body)).not.toContain('sensitive');
    expect(JSON.stringify(response.body)).not.toContain('passwd');
    expect(JSON.stringify(response.body)).not.toContain('stack');
  });

  it('INV-01: turns async rejections into INTERNAL via Express 5 native handling', async () => {
    const response = await supertest(buildApp()).get('/async-boom');

    expect(response.status).toBe(500);
    expect(response.body.error.code).toBe('INTERNAL');
    expect(JSON.stringify(response.body)).not.toContain('async sensitive');
  });

  it('INV-01: returns the canonical 404 shape for unmatched routes', async () => {
    const response = await supertest(buildApp()).get('/no-such-route');

    expect(response.status).toBe(404);
    expect(response.body).toEqual({
      error: { code: 'NOT_FOUND', message: 'Not found' },
    });
  });
});
