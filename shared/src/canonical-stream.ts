/**
 * Incremental contracts §3.5 canonical-body normalizer.
 *
 * The output is always a valid canonical-model prefix. Line breaks are held
 * after the last content until a later content character proves they are
 * internal; end() alone discards a still-trailing suffix. CR and surrogate
 * carries make delta boundaries irrelevant.
 */
export class CanonicalStreamNormalizer {
  private output = '';
  private pendingBreaks = '';
  private seenContent = false;
  private pendingCr = false;
  private pendingHighSurrogate = '';
  private ended = false;

  private assertActive(): void {
    if (this.ended) throw new TypeError('Cannot append after canonical normalization ended');
  }

  private content(character: string): void {
    if (this.seenContent) {
      this.output += this.pendingBreaks;
    }
    this.pendingBreaks = '';
    this.seenContent = true;
    this.output += character;
  }

  private lf(): void {
    if (this.seenContent) this.pendingBreaks += '\n';
  }

  private processCharacter(character: string): void {
    if (this.pendingCr) {
      this.pendingCr = false;
      if (character === '\n') {
        this.lf();
        return;
      }
      this.content('\r');
    }
    if (character === '\r') {
      this.pendingCr = true;
    } else if (character === '\n') {
      this.lf();
    } else {
      this.content(character);
    }
  }

  /** Append a provider/tool delta and return only newly emittable model text. */
  push(delta: string): string {
    this.assertActive();
    if (typeof delta !== 'string') throw new TypeError('Canonical delta must be a string');
    const previous = {
      output: this.output,
      pendingBreaks: this.pendingBreaks,
      seenContent: this.seenContent,
      pendingCr: this.pendingCr,
      pendingHighSurrogate: this.pendingHighSurrogate,
    };
    const before = this.output.length;
    try {
      const input = this.pendingHighSurrogate + delta;
      this.pendingHighSurrogate = '';
      for (let index = 0; index < input.length; index += 1) {
        const code = input.charCodeAt(index);
        if (code >= 0xd800 && code <= 0xdbff) {
          if (index + 1 >= input.length) {
            this.pendingHighSurrogate = input[index]!;
            break;
          }
          const low = input.charCodeAt(index + 1);
          if (low < 0xdc00 || low > 0xdfff) {
            throw new TypeError('Unpaired high surrogate in canonical body');
          }
          this.processCharacter(input[index]! + input[index + 1]!);
          index += 1;
          continue;
        }
        if (code >= 0xdc00 && code <= 0xdfff) {
          throw new TypeError('Unpaired low surrogate in canonical body');
        }
        this.processCharacter(input[index]!);
      }
      return this.output.slice(before);
    } catch (error) {
      this.output = previous.output;
      this.pendingBreaks = previous.pendingBreaks;
      this.seenContent = previous.seenContent;
      this.pendingCr = previous.pendingCr;
      this.pendingHighSurrogate = previous.pendingHighSurrogate;
      throw error;
    }
  }

  /** Current valid prefix; trailing line breaks remain deliberately unemitted. */
  current(): string {
    return this.output;
  }

  /** Finish the body, processing a held lone CR and dropping trailing breaks. */
  end(): string {
    if (this.ended) return this.output;
    if (this.pendingHighSurrogate.length > 0) {
      this.pendingHighSurrogate = '';
      throw new TypeError('Unpaired high surrogate at end of canonical body');
    }
    if (this.pendingCr) {
      this.pendingCr = false;
      this.content('\r');
    }
    this.pendingBreaks = '';
    this.ended = true;
    return this.output;
  }
}

export function normalizeCanonicalModel(value: string): string {
  const normalizer = new CanonicalStreamNormalizer();
  normalizer.push(value);
  return normalizer.end();
}

export function isUnicodeScalarText(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const low = value.charCodeAt(index + 1);
      if (low < 0xdc00 || low > 0xdfff) return false;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}
