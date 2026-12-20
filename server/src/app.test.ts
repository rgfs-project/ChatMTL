import supertest from 'supertest';
import { describe, expect, it } from 'vitest';

import { createApp, JSON_BODY_LIMIT } from './app';
import { createNullLogger } from './logger';

// Tests against the real application wiring (body parser, routes, 404,
// error handler) exactly as the server boots it.

describe('app (INV-01)', () => {
  it('INV-01: returns the canonical 404 shape for unknown routes', async () => {
    const response = await supertest(createApp(createNullLogger())).get('/api/does-not-exist');

    expect(response.status).toBe(404);
    expect(response.body).toEqual({
      error: { code: 'NOT_FOUND', message: 'Not found' },
    });
    expect(response.headers['content-type']).toContain('application/json');
  });

  it('INV-01: maps oversized JSON bodies to PAYLOAD_TOO_LARGE', async () => {
    const bigBody = { data: 'x'.repeat(256 * 1024) };
    const response = await supertest(createApp(createNullLogger()))
      .post('/api/health')
      .send(bigBody);

    expect(response.status).toBe(413);
    expect(response.body).toEqual({
      error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body too large' },
    });
  });

  it('INV-01: maps malformed JSON bodies to VALIDATION', async () => {
    const response = await supertest(createApp(createNullLogger()))
      .post('/api/health')
      .set('Content-Type', 'application/json')
      .send('{"broken"');

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      error: { code: 'VALIDATION', message: 'Request body must be valid JSON' },
    });
  });

  it('documents the JSON body limit used by the app', () => {
    expect(JSON_BODY_LIMIT).toBe('100kb');
  });
});
