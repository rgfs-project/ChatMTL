import { describe, expect, it } from 'vitest';

import {
  CanonicalStreamNormalizer,
  isUnicodeScalarText,
  normalizeCanonicalModel,
} from './canonical-stream';
import { CanonicalBodyNormalizer } from './conversation-format';

describe('Phase 6 canonical streaming normalization (INV-21)', () => {
  it('INV-21: flushes trailing breaks as internal content when later content arrives', () => {
    const normalizer = new CanonicalStreamNormalizer();
    expect(normalizer.push('a')).toBe('a');
    expect(normalizer.push('\n\n')).toBe('');
    expect(normalizer.current()).toBe('a');
    expect(normalizer.push('b')).toBe('\n\nb');
    expect(normalizer.end()).toBe('a\n\nb');
  });

  it('INV-21: owns terminal LF, leading empty lines, whitespace, and lone CR exactly', () => {
    expect(normalizeCanonicalModel('a\n')).toBe('a');
    expect(normalizeCanonicalModel('a\n\n')).toBe('a');
    expect(normalizeCanonicalModel('\n\na\n\n')).toBe('a');
    expect(normalizeCanonicalModel('\n \t\n')).toBe(' \t');
    expect(normalizeCanonicalModel('a\r')).toBe('a\r');
    expect(normalizeCanonicalModel('a\r\nb')).toBe('a\nb');
  });

  it('INV-21: carries split CRLF and surrogate pairs across deltas', () => {
    const normalizer = new CanonicalStreamNormalizer();
    normalizer.push('a\r');
    expect(normalizer.push('\nb')).toBe('\nb');
    expect(normalizer.end()).toBe('a\nb');
    const unicode = new CanonicalStreamNormalizer();
    unicode.push('\ud83d');
    expect(unicode.push('\ude00')).toBe('😀');
    expect(unicode.end()).toBe('😀');
  });

  it('INV-21: rejects unpaired surrogates before they become model output', () => {
    expect(() => normalizeCanonicalModel('\ud800')).toThrow(/surrogate/i);
    expect(() => normalizeCanonicalModel('\udc00')).toThrow(/surrogate/i);
    expect(isUnicodeScalarText('ok😀')).toBe(true);
    expect(isUnicodeScalarText('\ud800x')).toBe(false);
  });

  it('INV-21: rolls back the entire delta when a late surrogate is invalid', () => {
    const streamed = new CanonicalStreamNormalizer();
    streamed.push('prefix');
    expect(() => streamed.push('not-emitted\ud800x')).toThrow(/surrogate/i);
    expect(streamed.current()).toBe('prefix');
    expect(streamed.push('!')).toBe('!');
    const shared = new CanonicalBodyNormalizer();
    shared.push('prefix');
    expect(() => shared.push('not-emitted\ud800x')).toThrow(/surrogate/i);
    expect(shared.current()).toBe('prefix');
    shared.push('!');
    expect(shared.current()).toBe('prefix!');
  });
});
