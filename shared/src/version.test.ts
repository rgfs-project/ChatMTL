import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { APP_VERSION } from './version';

const packageJsonPath = fileURLToPath(new URL('../../package.json', import.meta.url));

describe('APP_VERSION', () => {
  it('stays in sync with the package.json version', () => {
    const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as { version: string };
    expect(APP_VERSION).toBe(pkg.version);
  });
});
