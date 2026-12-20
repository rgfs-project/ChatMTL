import express from 'express';
import supertest from 'supertest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createErrorHandler } from './middleware/error-handler';
import { notFoundHandler } from './middleware/not-found';
import { createNullLogger } from './logger';
import { strictObject, validateBody } from './validation';

// INV-02: every request body is schema-validated and unknown fields are
// rejected. These tests mount the real validation helper and error middleware
// on a minimal app, the same way routes in later phases will.
function buildApp() {
  const app = express();
  app.use(express.json());

  const schema = strictObject({
    name: z.string().min(1),
    age: z.number().int().optional(),
  });

  app.post('/echo', validateBody(schema), (req, res) => {
    res.status(200).json({ received: req.body });
  });

  app.use(notFoundHandler);
  app.use(createErrorHandler(createNullLogger()));
  return app;
}

describe('strictObject', () => {
  it('INV-02: rejects unknown keys at the schema level', () => {
    const schema = strictObject({ name: z.string() });
    expect(schema.safeParse({ name: 'a', extra: true }).success).toBe(false);
    expect(schema.safeParse({ name: 'a' }).success).toBe(true);
  });
});

describe('validateBody (INV-02)', () => {
  it('INV-02: rejects unknown fields with a canonical VALIDATION error', async () => {
    const response = await supertest(buildApp())
      .post('/echo')
      .send({ name: 'ada', unexpected: 'field' });

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('VALIDATION');
    expect(response.body.error.message).toBe('Request validation failed');
    expect(Array.isArray(response.body.error.details.issues)).toBe(true);
    expect(response.body.error.details.issues.length).toBeGreaterThan(0);
  });

  it('INV-02: rejects missing required fields', async () => {
    const response = await supertest(buildApp()).post('/echo').send({ age: 36 });
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('VALIDATION');
  });

  it('INV-02: rejects wrong types', async () => {
    const response = await supertest(buildApp()).post('/echo').send({ name: 42 });
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('VALIDATION');
  });

  it('INV-02: passes validated data to the handler and never leaks values into details', async () => {
    const response = await supertest(buildApp()).post('/echo').send({ name: 'ada', age: 36 });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ received: { name: 'ada', age: 36 } });

    const bad = await supertest(buildApp())
      .post('/echo')
      .send({ name: 'ada', extra: 'secret-value' });
    expect(JSON.stringify(bad.body)).not.toContain('secret-value');
  });
});
