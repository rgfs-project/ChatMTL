import { describe, expect, it } from 'vitest';

import { createHealthResponse } from './health';

describe('createHealthResponse (INV-03)', () => {
  it('INV-03: builds an explicit DTO with exactly status and version', () => {
    const dto = createHealthResponse('1.2.3');
    expect(dto).toEqual({ status: 'ok', version: '1.2.3' });
    expect(Object.keys(dto).sort()).toEqual(['status', 'version']);
  });
});
