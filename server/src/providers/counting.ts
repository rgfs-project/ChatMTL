export type ExactBodyTokenCounter = (exactSerializedRequestBody: string) => Promise<number>;

/** ADR-0001 §7 mandatory fallback for absent/unverified/invalid counting evidence. */
export function fallbackTokenCount(exactSerializedRequestBody: string): number {
  return Math.ceil(Buffer.byteLength(exactSerializedRequestBody, 'utf8') / 3);
}

export function validCounterResult(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
