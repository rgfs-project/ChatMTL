import { open, readFile, readdir, mkdir } from 'node:fs/promises';
import path from 'node:path';

import type { Logger } from '../logger';
import { atomicWriteFile, fsyncDirectory, removeFile } from '../storage/atomic';
import { KeyedLock } from '../storage/lock';
import type { DataPaths } from '../storage/paths';
import {
  parseCheckpoint,
  serializeCheckpoint,
  validateCheckpoint,
  validateCheckpointRecordClass,
  CheckpointValidationError,
  type GenerationCheckpoint,
} from './checkpoint';
import {
  decodeWalBytes,
  makeWalRecord,
  serializeWalRecord,
  validateWalRecord,
  WalValidationError,
  type WalKind,
  type WalRecord,
} from './wal';

export const DEFAULT_GENERATION_WAL_MAX_BYTES = 64 * 1024 * 1024;
export const DEFAULT_GENERATION_CHECKPOINT_MS = 1000;

export class DurableIOError extends Error {
  readonly operation: string;
  readonly uncertain: boolean;
  override readonly cause: unknown;

  constructor(operation: string, uncertain: boolean, cause: unknown) {
    super(`Durable ${operation} failed${uncertain ? ' with uncertain outcome' : ''}`);
    this.name = 'DurableIOError';
    this.operation = operation;
    this.uncertain = uncertain;
    this.cause = cause;
  }
}

export function isUncertainDurabilityError(error: unknown): boolean {
  return error instanceof DurableIOError && error.uncertain;
}

export interface DurableFaultHooks {
  beforeCheckpointRename?: (generationId: string) => void | Promise<void>;
  afterCheckpointRename?: (generationId: string) => void | Promise<void>;
  beforeWalAppend?: (generationId: string) => void | Promise<void>;
  afterWalAppend?: (generationId: string) => void | Promise<void>;
  beforeWalFsync?: (generationId: string) => void | Promise<void>;
  afterWalFsync?: (generationId: string) => void | Promise<void>;
  beforeCleanup?: (generationId: string, target: 'wal' | 'checkpoint') => void | Promise<void>;
  /** Fault injection for the read used to classify an uncertain write. */
  verifyRead?: (operation: 'checkpoint' | 'initial-checkpoint' | 'wal') => void | Promise<void>;
  beforeTempCleanup?: (target: string) => void | Promise<void>;
}

export interface DurableStoreOptions {
  paths: DataPaths;
  logger?: Logger;
  now?: () => number;
  startedAt?: number;
  walMaxBytes?: number;
  faultHooks?: DurableFaultHooks;
}

export interface WalReadResult {
  records: WalRecord[];
  completeBytes: number;
  incompleteTail: string;
  bytes: Buffer;
}

export interface AppendWalResult {
  record: WalRecord;
  serialized: string;
  completeBytes: number;
}

function code(error: unknown): string | undefined {
  return (error as { code?: unknown })?.code as string | undefined;
}

function missing(error: unknown): boolean {
  return code(error) === 'ENOENT';
}

function asBuffer(value: Uint8Array): Buffer {
  return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
}

/** Single-process durable artifact store. Every mutation is generation-lock serialized. */
export class DurableGenerationStore {
  readonly paths: DataPaths;
  readonly walMaxBytes: number;
  private readonly logger: Logger | undefined;
  private readonly now: () => number;
  private readonly faultHooks: DurableFaultHooks;
  private readonly locks = new KeyedLock();
  private initialization: Promise<void> | null = null;

  constructor(options: DurableStoreOptions) {
    this.paths = options.paths;
    this.logger = options.logger;
    this.now = options.now ?? Date.now;
    this.walMaxBytes = options.walMaxBytes ?? DEFAULT_GENERATION_WAL_MAX_BYTES;
    this.faultHooks = options.faultHooks ?? {};
    if (!Number.isSafeInteger(this.walMaxBytes) || this.walMaxBytes < 0) {
      throw new TypeError('GENERATION_WAL_MAX_BYTES must be a non-negative safe integer');
    }
  }

  initialize(): Promise<void> {
    this.initialization ??= (async () => {
      await mkdir(this.paths.generationsDirectory(), { recursive: true, mode: 0o700 });
      await this.cleanupTempFiles();
    })();
    return this.initialization;
  }

  withGenerationLock<T>(generationId: string, operation: () => Promise<T> | T): Promise<T> {
    return this.locks.runExclusive(`generation\0${generationId}`, operation);
  }

  private checkpointPath(generationId: string): string {
    return this.paths.generationCheckpointPath(generationId);
  }

  private walPath(generationId: string): string {
    return this.paths.generationWalPath(generationId);
  }

  async readCheckpoint(generationId: string): Promise<GenerationCheckpoint> {
    const target = this.checkpointPath(generationId);
    let text: string;
    try {
      text = await readFile(target, 'utf8');
    } catch (error) {
      throw new DurableIOError('checkpoint read', false, error);
    }
    return parseCheckpoint(text);
  }

  async tryReadCheckpoint(generationId: string): Promise<GenerationCheckpoint | null> {
    try {
      return await this.readCheckpoint(generationId);
    } catch (error) {
      if (error instanceof DurableIOError && missing(error.cause)) return null;
      throw error;
    }
  }

  async readWal(generationId: string, required = true): Promise<WalReadResult> {
    const target = this.walPath(generationId);
    let bytes: Buffer;
    try {
      bytes = await readFile(target);
    } catch (error) {
      if (!required && missing(error)) {
        return { records: [], completeBytes: 0, incompleteTail: '', bytes: Buffer.alloc(0) };
      }
      throw new DurableIOError('WAL read', false, error);
    }
    let decoded: ReturnType<typeof decodeWalBytes>;
    try {
      decoded = decodeWalBytes(bytes);
    } catch (error) {
      throw new WalValidationError(
        `WAL decode failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const records = decoded.records.map((record) => {
      validateWalRecord(record);
      if (record.generationId !== generationId) {
        throw new WalValidationError('WAL generation id does not match its checkpoint');
      }
      return record;
    });
    let previousEvent = 0;
    let previousEpoch: number | null = null;
    const offsets: Record<WalKind, number> = { content: 0, reasoning: 0 };
    for (const record of records) {
      if (record.eventId <= previousEvent) throw new WalValidationError('WAL event ids regress');
      if (previousEpoch !== null && record.epoch <= previousEpoch) {
        throw new WalValidationError('WAL epochs regress');
      }
      if (record.offset !== offsets[record.kind]) {
        throw new WalValidationError('WAL stream offset gap or overlap');
      }
      offsets[record.kind] += record.length;
      previousEvent = record.eventId;
      previousEpoch = record.epoch;
    }
    return {
      records,
      completeBytes: decoded.completeBytes,
      incompleteTail: decoded.incompleteTail,
      bytes,
    };
  }

  async truncateWalTail(generationId: string): Promise<void> {
    return this.withGenerationLock(generationId, () => this.truncateWalTailLocked(generationId));
  }

  async truncateWalTailLocked(generationId: string): Promise<void> {
    const target = this.walPath(generationId);
    let bytes: Buffer;
    try {
      bytes = await readFile(target);
    } catch (error) {
      if (missing(error)) return;
      throw error;
    }
    const decoded = decodeWalBytes(bytes);
    const tailLength = decoded.incompleteTailBytes?.byteLength ?? Buffer.byteLength(decoded.incompleteTail);
    if (tailLength === 0) return;
    const handle = await open(target, 'r+');
    try {
      await handle.truncate(decoded.completeBytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  /** Validate checkpoint evidence against the complete WAL prefix it claims. */
  validateCheckpointWalEvidence(checkpoint: GenerationCheckpoint, wal: WalReadResult): void {
    if (checkpoint.walBytes > wal.completeBytes) {
      throw new WalValidationError('Checkpoint walBytes exceeds complete WAL evidence');
    }
    const prefix = wal.bytes.subarray(0, checkpoint.walBytes);
    let decoded: ReturnType<typeof decodeWalBytes>;
    try {
      decoded = decodeWalBytes(prefix);
    } catch (error) {
      throw new WalValidationError(`Checkpoint WAL prefix is invalid: ${String(error)}`);
    }
    if (decoded.incompleteTail.length !== 0 || decoded.completeBytes !== checkpoint.walBytes) {
      throw new WalValidationError('Checkpoint walBytes is not a complete-record prefix');
    }
    let content = '';
    let reasoning = '';
    for (const record of decoded.records) {
      if (record.kind === 'content') content += record.payload;
      else reasoning += record.payload;
    }
    if (
      content !== checkpoint.walContentSnapshot ||
      reasoning !== checkpoint.walReasoningSnapshot ||
      Buffer.byteLength(content) !== checkpoint.walContentUtf8Bytes ||
      Buffer.byteLength(reasoning) !== checkpoint.walReasoningUtf8Bytes
    ) {
      throw new WalValidationError('Checkpoint immutable WAL snapshot mismatch');
    }
  }

  private async nextEpochLocked(
    generationId: string,
    checkpoint: GenerationCheckpoint,
  ): Promise<number> {
    const wal = await this.readWal(generationId, false);
    const maximum = wal.records.reduce(
      (value, record) => Math.max(value, record.epoch),
      checkpoint.epoch,
    );
    if (!Number.isSafeInteger(maximum + 1))
      throw new DurableIOError('epoch allocation', true, new Error('epoch overflow'));
    return maximum + 1;
  }

  async writeCheckpoint(
    generationId: string,
    update: (current: GenerationCheckpoint) => GenerationCheckpoint,
    options: { expectedEpoch?: number } = {},
  ): Promise<GenerationCheckpoint> {
    return this.withGenerationLock(generationId, () =>
      this.writeCheckpointLocked(generationId, update, options),
    );
  }

  async writeCheckpointLocked(
    generationId: string,
    update: (current: GenerationCheckpoint) => GenerationCheckpoint,
    options: { expectedEpoch?: number } = {},
  ): Promise<GenerationCheckpoint> {
    const current = await this.readCheckpoint(generationId);
    if (options.expectedEpoch !== undefined && current.epoch !== options.expectedEpoch) {
      throw new DurableIOError('stale checkpoint write', false, new Error('epoch fence'));
    }
    const epoch = await this.nextEpochLocked(generationId, current);
    const next = update({ ...current, epoch });
    if (next.generationId !== generationId || next.epoch !== epoch) {
      throw new CheckpointValidationError('Checkpoint identity/epoch fence mismatch');
    }
    validateCheckpoint(next);
    const target = this.checkpointPath(generationId);
    const before = await readFile(target).catch((error: unknown) => {
      if (missing(error)) return null;
      throw error;
    });
    try {
      await atomicWriteFile(this.paths, target, serializeCheckpoint(next), {
        beforeRename: () => this.faultHooks.beforeCheckpointRename?.(generationId),
      });
      await this.faultHooks.afterCheckpointRename?.(generationId);
      return next;
    } catch (error) {
      let after: Buffer | null;
      try {
        await this.faultHooks.verifyRead?.('checkpoint');
        after = await readFile(target);
      } catch (verificationError) {
        if (!missing(verificationError)) {
          throw new DurableIOError('checkpoint verification', true, verificationError);
        }
        after = null;
      }
      const unchanged = before === null ? after === null : after !== null && before.equals(after);
      throw new DurableIOError('checkpoint write', !unchanged, error);
    }
  }

  async createCheckpoint(checkpoint: GenerationCheckpoint): Promise<GenerationCheckpoint> {
    return this.withGenerationLock(checkpoint.generationId, async () => {
      const existing = await this.tryReadCheckpoint(checkpoint.generationId);
      if (existing !== null)
        throw new DurableIOError('initial checkpoint', false, new Error('already exists'));
      const epoch = checkpoint.epoch;
      const next = { ...checkpoint, epoch };
      validateCheckpointRecordClass(next, 'initial');
      const target = this.checkpointPath(checkpoint.generationId);
      try {
        await atomicWriteFile(this.paths, target, serializeCheckpoint(next), {
          beforeRename: () => this.faultHooks.beforeCheckpointRename?.(checkpoint.generationId),
        });
        await this.faultHooks.afterCheckpointRename?.(checkpoint.generationId);
        return next;
      } catch (error) {
        let after: GenerationCheckpoint | null;
        try {
          await this.faultHooks.verifyRead?.('initial-checkpoint');
          after = await this.tryReadCheckpoint(checkpoint.generationId);
        } catch (verificationError) {
          throw new DurableIOError('initial checkpoint verification', true, verificationError);
        }
        throw new DurableIOError('initial checkpoint', after !== null, error);
      }
    });
  }

  async appendWal(
    generationId: string,
    input: { kind: WalKind; payload: string; eventId?: number },
  ): Promise<AppendWalResult> {
    return this.withGenerationLock(generationId, () => this.appendWalLocked(generationId, input));
  }

  /** Caller holds the generation lock through ordered event/ring insertion. */
  async appendWalLocked(
    generationId: string,
    input: { kind: WalKind; payload: string; eventId?: number },
  ): Promise<AppendWalResult> {
    const checkpoint = await this.readCheckpoint(generationId);
    const wal = await this.readWal(generationId, false);
    if (wal.incompleteTail.length > 0) {
      throw new DurableIOError(
        'WAL append',
        true,
        new Error('incomplete tail requires startup recovery'),
      );
    }
    const maximumEvent = wal.records.reduce(
      (value, record) => Math.max(value, record.eventId),
      checkpoint.eventIdHighWater,
    );
    const eventId = input.eventId ?? maximumEvent + 1;
    if (!Number.isSafeInteger(eventId) || eventId <= maximumEvent || eventId < 1) {
      throw new WalValidationError('WAL event id must increase above high-water');
    }
    const epoch = await this.nextEpochLocked(generationId, checkpoint);
    const offset = wal.records.reduce(
      (value, record) => (record.kind === input.kind ? value + record.length : value),
      0,
    );
    const record = makeWalRecord({
      generationId,
      eventId,
      kind: input.kind,
      offset,
      payload: input.payload,
      epoch,
    });
    const serialized = serializeWalRecord(record);
    const serializedBytes = Buffer.byteLength(serialized);
    if (wal.completeBytes + serializedBytes > this.walMaxBytes) {
      throw new DurableIOError('WAL bound', false, new Error('PAYLOAD_TOO_LARGE'));
    }
    const target = this.walPath(generationId);
    const before = wal.bytes;
    let handle: Awaited<ReturnType<typeof open>> | null = null;
    try {
      await this.faultHooks.beforeWalAppend?.(generationId);
      handle = await open(target, 'a', 0o600);
      await handle.writeFile(serialized, 'utf8');
      await this.faultHooks.afterWalAppend?.(generationId);
      await this.faultHooks.beforeWalFsync?.(generationId);
      await handle.sync();
      await this.faultHooks.afterWalFsync?.(generationId);
      await handle.close();
      handle = null;
      if (before.length === 0) await fsyncDirectory(path.dirname(target));
      return { record, serialized, completeBytes: wal.completeBytes + serializedBytes };
    } catch (error) {
      await handle?.close().catch(() => undefined);
      let after: Buffer;
      try {
        await this.faultHooks.verifyRead?.('wal');
        after = await readFile(target);
      } catch (verificationError) {
        if (!missing(verificationError)) {
          throw new DurableIOError('WAL append verification', true, verificationError);
        }
        after = Buffer.alloc(0);
      }
      const newBytes = after.subarray(before.length);
      let completeNewRecord = false;
      if (newBytes.length > 0) {
        try {
          const decoded = decodeWalBytes(newBytes);
          completeNewRecord = decoded.records.length > 0 && decoded.incompleteTail.length === 0;
        } catch (verificationError) {
          throw new DurableIOError('WAL append verification', true, verificationError);
        }
      }
      throw new DurableIOError(
        'WAL append',
        completeNewRecord || after.length !== before.length,
        error,
      );
    }
  }

  /** Persist a tombstone before any in-memory 404 or file cleanup. */
  async tombstone(
    generationId: string,
    reason: string,
    evictedAt = this.now(),
  ): Promise<GenerationCheckpoint> {
    return this.writeCheckpoint(generationId, (current) => ({
      ...current,
      evictedAt,
      evictionReason: reason,
    }));
  }

  /** WAL unlink first, checkpoint/tombstone unlink last. */
  async cleanupArtifacts(generationId: string): Promise<void> {
    await this.faultHooks.beforeCleanup?.(generationId, 'wal');
    await removeFile(this.paths, this.walPath(generationId), true);
    await this.faultHooks.beforeCleanup?.(generationId, 'checkpoint');
    await removeFile(this.paths, this.checkpointPath(generationId), true);
  }

  async cleanupTempFiles(): Promise<void> {
    const directory = this.paths.generationsDirectory();
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (missing(error)) return;
      throw new DurableIOError('temp cleanup', true, error);
    }
    for (const entry of entries) {
      if (!entry.isFile() || !/^\..+\.[A-Za-z0-9_-]+\.tmp$/.test(entry.name)) continue;
      const target = this.paths.assertInside(path.join(directory, entry.name));
      // Startup runs before any writer exists: every recognized temp is
      // non-evidence, regardless of its timestamp. Unknown names survive.
      await this.faultHooks.beforeTempCleanup?.(target);
      await removeFile(this.paths, target, false);
    }
  }

  async listCheckpointIds(): Promise<string[]> {
    const entries = await readdir(this.paths.generationsDirectory(), { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile())
      .map(
        (entry) =>
          /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/.exec(
            entry.name,
          )?.[1],
      )
      .filter((id): id is string => id !== undefined)
      .sort();
  }

  async listWalIds(): Promise<string[]> {
    const entries = await readdir(this.paths.generationsDirectory(), { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile())
      .map(
        (entry) =>
          /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.wal\.jsonl$/.exec(
            entry.name,
          )?.[1],
      )
      .filter((id): id is string => id !== undefined)
      .sort();
  }
}

export { CheckpointValidationError, WalValidationError };
export type { GenerationCheckpoint } from './checkpoint';
export { asBuffer };
