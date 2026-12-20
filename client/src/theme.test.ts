import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

import { describe, expect, it, vi } from 'vitest';

const html = readFileSync(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');

function extractInlineThemeScript(source: string): string {
  const script = source.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  if (script === undefined) {
    throw new Error('client/index.html must contain an inline pre-paint theme script');
  }
  return script;
}

const inlineThemeScript = extractInlineThemeScript(html);

function runThemeScript(storedTheme: string | null, systemDark: boolean, storageThrows = false) {
  const classList = { add: vi.fn() };
  const documentElement = {
    classList,
    dataset: {} as Record<string, string>,
    style: { colorScheme: '' },
  };
  const getItem = vi.fn(() => {
    if (storageThrows) {
      throw new DOMException('Storage disabled', 'SecurityError');
    }
    return storedTheme;
  });
  const matchMedia = vi.fn(() => ({ matches: systemDark }));

  runInNewContext(inlineThemeScript, {
    window: { localStorage: { getItem }, matchMedia },
    document: { documentElement },
  });

  return { classList, documentElement, getItem, matchMedia };
}

describe('client/index.html pre-paint theme resolution', () => {
  it.each(['light', 'dark'] as const)('uses stored %s instead of the system theme', (theme) => {
    const result = runThemeScript(theme, theme === 'light');

    expect(result.getItem).toHaveBeenCalledWith('theme');
    expect(result.matchMedia).not.toHaveBeenCalled();
    expect(result.documentElement.dataset.theme).toBe(theme);
    expect(result.documentElement.style.colorScheme).toBe(theme);
    expect(result.classList.add).toHaveBeenCalledWith(theme);
  });

  it.each([null, 'system', 'invalid'])(
    'resolves stored theme %s from prefers-color-scheme',
    (storedTheme) => {
      const dark = runThemeScript(storedTheme, true);
      const light = runThemeScript(storedTheme, false);

      expect(dark.documentElement.dataset.theme).toBe('dark');
      expect(dark.documentElement.style.colorScheme).toBe('dark');
      expect(light.documentElement.dataset.theme).toBe('light');
      expect(light.documentElement.style.colorScheme).toBe('light');
      expect(dark.matchMedia).toHaveBeenCalledWith('(prefers-color-scheme: dark)');
    },
  );

  it('falls back to the system theme when localStorage is unavailable', () => {
    const result = runThemeScript(null, true, true);

    expect(result.documentElement.dataset.theme).toBe('dark');
    expect(result.documentElement.style.colorScheme).toBe('dark');
  });
});
