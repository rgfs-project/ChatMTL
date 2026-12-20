export type SseRecord =
  | { kind: 'event'; id: string | null; event: string; data: string }
  | { kind: 'comment'; text: string };

/** Small deterministic SSE reader used by integration tests and verify. */
export class SseReader {
  readonly response: Response;
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly decoder = new TextDecoder();
  private buffer = '';
  private dataLines: string[] = [];
  private eventName = 'message';
  private eventId: string | null = null;
  private records: SseRecord[] = [];
  private eof = false;
  private pending: Promise<SseRecord | null> | null = null;

  constructor(response: Response) {
    this.response = response;
    if (response.body === null) throw new Error('SSE response has no body');
    this.reader = response.body.getReader();
  }

  async next(timeoutMs = 5_000): Promise<SseRecord | null> {
    const record = this.records.shift();
    if (record !== undefined) return record;
    if (this.eof) return null;
    if (this.pending === null) {
      this.pending = this.readRecord().finally(() => {
        this.pending = null;
      });
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        this.pending,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('Timed out waiting for SSE record')),
            timeoutMs,
          );
        }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  async nextEvent(timeoutMs = 5_000): Promise<Extract<SseRecord, { kind: 'event' }> | null> {
    while (true) {
      const record = await this.next(timeoutMs);
      if (record === null || record.kind === 'event') return record;
    }
  }

  async cancel(): Promise<void> {
    this.eof = true;
    try {
      await this.reader.cancel();
    } catch {
      // The peer may already have closed the socket.
    }
  }

  private async readRecord(): Promise<SseRecord | null> {
    while (true) {
      const record = this.records.shift();
      if (record !== undefined) return record;
      if (this.eof) return null;
      const result = await this.reader.read();
      if (result.done) {
        this.eof = true;
        this.buffer += this.decoder.decode();
        this.parseBuffer(true);
      } else {
        this.buffer += this.decoder.decode(result.value, { stream: true });
        this.parseBuffer(false);
      }
    }
  }

  private parseBuffer(final: boolean): void {
    let newlineIndex: number;
    while ((newlineIndex = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + 1);
      this.consumeLine(line.endsWith('\r') ? line.slice(0, -1) : line);
    }
    if (final && this.buffer.length > 0) {
      const line = this.buffer;
      this.buffer = '';
      this.consumeLine(line.endsWith('\r') ? line.slice(0, -1) : line);
    }
    if (final) this.dispatchEvent();
  }

  private consumeLine(line: string): void {
    if (line === '') {
      this.dispatchEvent();
      return;
    }
    if (line.startsWith(':')) {
      this.records.push({ kind: 'comment', text: line.slice(1).trimStart() });
      return;
    }
    if (line.startsWith('data:')) {
      let value = line.slice(5);
      if (value.startsWith(' ')) value = value.slice(1);
      this.dataLines.push(value);
      return;
    }
    if (line.startsWith('event:')) {
      this.eventName = line.slice(6).trimStart();
      return;
    }
    if (line.startsWith('id:')) {
      this.eventId = line.slice(3).trimStart();
    }
  }

  private dispatchEvent(): void {
    if (this.dataLines.length === 0 && this.eventName === 'message' && this.eventId === null) {
      return;
    }
    if (this.dataLines.length > 0) {
      this.records.push({
        kind: 'event',
        id: this.eventId,
        event: this.eventName,
        data: this.dataLines.join('\n'),
      });
    }
    this.dataLines = [];
    this.eventName = 'message';
    this.eventId = null;
  }
}

export async function openSse(url: string, init: RequestInit = {}): Promise<SseReader> {
  const response = await fetch(url, {
    ...init,
    headers: { Accept: 'text/event-stream', ...init.headers },
  });
  if (!response.ok) {
    throw new Error(`SSE endpoint returned HTTP ${response.status}`);
  }
  return new SseReader(response);
}
