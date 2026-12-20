/** A small in-process FIFO keyed mutex.  It is intentionally not a cross-process lock. */
export class KeyedLock {
  private readonly tails = new Map<string, Promise<void>>();

  async acquire(key: string): Promise<() => Promise<void>> {
    if (typeof key !== 'string' || key.length === 0) {
      throw new TypeError('Lock key must not be empty');
    }
    const previous = this.tails.get(key) ?? Promise.resolve();
    let releaseCurrent!: () => void;
    const current = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });
    const tail = previous.then(() => current);
    this.tails.set(key, tail);
    await previous;
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      releaseCurrent();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    };
  }

  async runExclusive<T>(key: string, operation: () => Promise<T> | T): Promise<T> {
    const release = await this.acquire(key);
    try {
      return await operation();
    } finally {
      await release();
    }
  }
}

/** Process-wide queue used for cap reservations and each derived index. */
export class AsyncQueue extends KeyedLock {
  async run<T>(operation: () => Promise<T> | T): Promise<T> {
    return this.runExclusive('process', operation);
  }
}
