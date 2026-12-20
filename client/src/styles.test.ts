import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/**
 * Accessibility regression coverage (WCAG 2.1 AA, docs/DESIGN.md §9):
 * every foreground/background token pair used by the UI must keep a
 * contrast ratio of at least 4.5:1 for text in both themes. This test
 * parses the actual stylesheet tokens, so token changes that drop contrast
 * fail the suite.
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

// Pairs actually used by the UI: text on backgrounds, muted meta text,
// the accent button (default + hover surface), and status colors on surface.
const PAIRS: Array<[string, string]> = [
  ['color-text', 'color-bg'],
  ['color-text-muted', 'color-bg'],
  ['color-text-muted', 'color-surface'],
  ['color-accent', 'color-surface'],
  ['color-accent', 'color-surface-hover'],
  ['color-ok', 'color-surface'],
  ['color-error', 'color-surface'],
];

describe('styles.css design tokens (WCAG 2.1 AA contrast)', () => {
  it.each(PAIRS)('light theme: %s on %s has contrast >= 4.5:1', (fg, bg) => {
    const foreground = light[fg];
    const background = light[bg];
    expect(foreground, `missing light token --${fg}`).toBeDefined();
    expect(background, `missing light token --${bg}`).toBeDefined();
    expect(contrastRatio(foreground ?? '', background ?? '')).toBeGreaterThanOrEqual(4.5);
  });

  it.each(PAIRS)('dark theme: %s on %s has contrast >= 4.5:1', (fg, bg) => {
    const foreground = dark[fg];
    const background = dark[bg];
    expect(foreground, `missing dark token --${fg}`).toBeDefined();
    expect(background, `missing dark token --${bg}`).toBeDefined();
    expect(contrastRatio(foreground ?? '', background ?? '')).toBeGreaterThanOrEqual(4.5);
  });
});
