import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/**
 * Accessibility regression coverage (WCAG 2.2 AA, docs/DESIGN.md §9).
 * These tests parse the actual stylesheet tokens so token changes that drop
 * text or focus-indicator contrast fail the suite.
 */
const css = readFileSync(fileURLToPath(new URL('./styles.css', import.meta.url)), 'utf8');

function luminance(hex: string): number {
  const value = hex.replace('#', '');
  const channels = [0, 2, 4].map((offset) => parseInt(value.slice(offset, offset + 2), 16) / 255);
  const [r = 0, g = 0, b = 0] = channels.map((c) =>
    c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(foreground: string, background: string): number {
  const l1 = luminance(foreground);
  const l2 = luminance(background);
  const [lighter, darker] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (lighter + 0.05) / (darker + 0.05);
}

function parseTokens(block: string): Record<string, string> {
  const tokens: Record<string, string> = {};
  for (const match of block.matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})\b/g)) {
    const [, name, value] = match;
    if (name !== undefined && value !== undefined) {
      tokens[name] = value;
    }
  }
  return tokens;
}

const [lightBlock = '', darkBlock = ''] = css.split(":root[data-theme='dark']");
const light = parseTokens(lightBlock);
const dark = parseTokens(darkBlock);

const TEXT_FOREGROUNDS = [
  'color-text',
  'color-text-muted',
  'color-accent',
  'color-ok',
  'color-error',
];
const SURFACES = ['color-bg', 'color-surface', 'color-surface-hover'];
const TEXT_PAIRS = TEXT_FOREGROUNDS.flatMap((foreground) =>
  SURFACES.map((background) => [foreground, background] as [string, string]),
);

// The accent focus outline can be adjacent to the page, status surface, or
// hovered button surface. WCAG 1.4.11 requires at least 3:1 for this indicator.
const FOCUS_INDICATOR_PAIRS: Array<[string, string]> = [
  ['color-accent', 'color-bg'],
  ['color-accent', 'color-surface'],
  ['color-accent', 'color-surface-hover'],
];

function expectContrast(
  tokens: Record<string, string>,
  pairs: Array<[string, string]>,
  minimum: number,
  theme: string,
) {
  return pairs.map(([fg, bg]) => ({
    fg,
    bg,
    test: () => {
      const foreground = tokens[fg];
      const background = tokens[bg];
      expect(foreground, `missing ${theme} token --${fg}`).toBeDefined();
      expect(background, `missing ${theme} token --${bg}`).toBeDefined();
      expect(contrastRatio(foreground ?? '', background ?? '')).toBeGreaterThanOrEqual(minimum);
    },
  }));
}

describe('styles.css design tokens (WCAG 2.2 AA contrast)', () => {
  it.each(expectContrast(light, TEXT_PAIRS, 4.5, 'light'))(
    'light theme: $fg on $bg has text contrast >= 4.5:1',
    ({ test }) => test(),
  );

  it.each(expectContrast(dark, TEXT_PAIRS, 4.5, 'dark'))(
    'dark theme: $fg on $bg has text contrast >= 4.5:1',
    ({ test }) => test(),
  );

  it.each(expectContrast(light, FOCUS_INDICATOR_PAIRS, 3, 'light'))(
    'light theme: $fg focus indicator on $bg has non-text contrast >= 3:1',
    ({ test }) => test(),
  );

  it.each(expectContrast(dark, FOCUS_INDICATOR_PAIRS, 3, 'dark'))(
    'dark theme: $fg focus indicator on $bg has non-text contrast >= 3:1',
    ({ test }) => test(),
  );
});

describe('styles.css meta text regression', () => {
  it('uses a specific selector, sans stack, and no !important margin workaround', () => {
    const metaRule = css.match(/\.status \.meta\s*\{([^}]*)\}/s)?.[1];

    expect(metaRule).toBeDefined();
    expect(metaRule).toContain('margin: var(--space-1) 0 0;');
    expect(metaRule).toContain('font-family: var(--font-sans);');
    expect(metaRule).not.toContain('font-family: var(--font-mono);');
    expect(metaRule).not.toContain('!important');
  });
});
