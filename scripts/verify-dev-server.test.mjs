import { describe, expect, it } from 'vitest';

import { parseDevServerArguments, WINDOWS_PROCESS_QUERY } from './verify-dev-server.mjs';

describe('Windows CIM adapter', () => {
  it('uses UTC DateTime ticks for spawn-window comparisons', () => {
    expect(WINDOWS_PROCESS_QUERY).toContain('CreationDate.ToUniversalTime().Ticks.ToString()');
    expect(WINDOWS_PROCESS_QUERY).not.toContain('CreationDate.Ticks.ToString()');
  });
});

describe('verify-dev-server command parsing', () => {
  it('preserves arguments from the simple direct node form', () => {
    const pkg = {
      scripts: { 'dev:server': 'node --watch --import tsx server/src/index.ts' },
    };

    expect(parseDevServerArguments(pkg)).toEqual([
      '--watch',
      '--import',
      'tsx',
      'server/src/index.ts',
    ]);
  });

  it('accepts the equals form of the tsx import', () => {
    const pkg = { scripts: { 'dev:server': 'node --watch --import=tsx server/src/index.ts' } };

    expect(parseDevServerArguments(pkg)).toEqual([
      '--watch',
      '--import=tsx',
      'server/src/index.ts',
    ]);
  });

  it.each([
    'npm run dev:server',
    'node  --watch server/src/index.ts',
    'node --watch "server src/index.ts"',
    'node --watch server/src/index.ts && node other.js',
    'node --watch server/src/index.ts > output.log',
    'node -e print',
    'node --eval print',
    'node --inspect --watch --import tsx server/src/index.ts',
    'node --watch --import tsx ../outside/index.ts',
  ])('fails closed for unsupported command: %s', (command) => {
    expect(() => parseDevServerArguments({ scripts: { 'dev:server': command } })).toThrow();
  });
});
