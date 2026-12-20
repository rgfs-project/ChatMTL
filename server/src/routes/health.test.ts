import supertest from 'supertest';
import { describe, expect, it } from 'vitest';

import { APP_VERSION } from '@shared/version';

import { createApp } from '../app';
import { createNullLogger } from '../logger';

describe('GET /api/health (INV-03)', () => {
  it('INV-03: returns 200 with exactly the health DTO shape', async () => {
    const response = await supertest(createApp(createNullLogger())).get('/api/health');

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.body).toEqual({ status: 'ok', version: APP_VERSION });
    expect(Object.keys(response.body).sort()).toEqual(['status', 'version']);
  });

  it('INV-03: exposes no environment values, paths, or dependency versions', async () => {
    const response = await supertest(createApp(createNullLogger())).get('/api/health');
    const serialized = JSON.stringify(response.body);

    // The DTO is explicit (exactly two keys above); this guards the values too.
    expect(serialized).not.toContain(process.env.PATH ?? 'undefined-path');
    expect(serialized).not.toContain(process.env.HOME ?? 'undefined-home');
    expect(serialized).not.toContain('node_modules');
    expect(serialized).not.toContain('express');
  });
});
