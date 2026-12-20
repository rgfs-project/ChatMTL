import { readFile } from 'node:fs/promises';

import { createConversationSummary, type ConversationSummary } from '@shared/conversation';
import { isConversationSummary } from '@shared/conversation-guards';
import { parseFrontMatter, type FrontMatter } from '@shared/conversation-format';

import type { Logger } from '../logger';
import { atomicWriteFile, removeFile } from '../storage/atomic';
import { KeyedLock } from '../storage/lock';
import type { ConversationStorage } from '../storage/conversation-storage';

export interface ConversationIndexOptions {
  logger?: Logger;
}

function frontMatterFromRaw(raw: string): FrontMatter | null {
  try {
    const text = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    const lines = text.split('\n');
    if (lines[0] !== '---') return null;
    const closing = lines.indexOf('---', 1);
    if (closing < 0) return null;
    return parseFrontMatter(lines.slice(1, closing).join('\n'));
  } catch {
    return null;
  }
}

function malformedEntry(id: string, raw: string): ConversationSummary {
  const frontMatter = frontMatterFromRaw(raw);
  const messageCount = raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((line) => /^[ \t]*<!--[ \t]*cc:/.test(line)).length;
  return createConversationSummary({
    id,
    title: frontMatter?.title ?? 'Malformed conversation',
    createdAt: frontMatter?.createdAt ?? '',
    updatedAt: frontMatter?.updatedAt ?? '',
    messageCount,
    malformed: true,
  });
}

/**
 * Derived, rebuildable conversation index.  Canonical reads happen outside
 * the index write queue; the queue covers only dirty/index replacement, so a
 * rebuild never acquires conversation locks while holding the index lock.
 */
export class ConversationIndex {
  private static readonly writeQueues = new KeyedLock();

  private readonly logger: Logger | undefined;
  private cache = new Map<string, ConversationSummary>();
  private loaded = false;
  private dirty = true;
  private revision = 0;
  private initialization: Promise<void> | null = null;

  constructor(
    readonly storage: ConversationStorage,
    options: ConversationIndexOptions = {},
  ) {
    this.logger = options.logger;
  }

  private get queueKey(): string {
    return this.storage.paths.indexPath();
  }

  /** Called by storage after a canonical mutation; never reads canonical data. */
  async invalidate(
    conversationId: string | null,
    change: 'changed' | 'deleted' = 'changed',
  ): Promise<void> {
    this.dirty = true;
    this.revision += 1;
    if (conversationId !== null) this.cache.delete(conversationId);
    await ConversationIndex.writeQueues.runExclusive(this.queueKey, async () => {
      await atomicWriteFile(this.storage.paths, this.storage.paths.dirtyMarkerPath(), 'dirty\n');
      if (change === 'deleted') {
        // Remove the id from the derived file even if this instance has not
        // loaded its cache yet. The dirty marker still forces a canonical
        // rebuild on the next read; unrelated malformed derived entries are
        // never treated as canonical evidence.
        let remaining: ConversationSummary[];
        if (this.loaded) {
          remaining = [...this.cache.values()].map(createConversationSummary);
        } else {
          try {
            const raw = await readFile(this.storage.paths.indexPath(), 'utf8');
            const parsed: unknown = JSON.parse(raw);
            remaining = Array.isArray(parsed)
              ? parsed
                  .filter(isConversationSummary)
                  .filter((entry) => entry.id !== conversationId)
                  .map(createConversationSummary)
              : [];
          } catch (error) {
            if ((error as { code?: unknown })?.code === 'ENOENT') remaining = [];
            else if (error instanceof SyntaxError) remaining = [];
            else throw error;
          }
        }
        await atomicWriteFile(
          this.storage.paths,
          this.storage.paths.indexPath(),
          `${JSON.stringify(remaining, null, 2)}\n`,
        );
      }
    });
  }

  async markDirty(
    conversationId: string | null = null,
    change: 'changed' | 'deleted' = 'changed',
  ): Promise<void> {
    return this.invalidate(conversationId, change);
  }

  initialize(): Promise<void> {
    if (this.initialization === null) {
      this.initialization = (async () => {
        await this.storage.initialize();
        // Startup always reconstructs from canonical data.  This covers a
        // missing, unparseable, dirty, or hand-edited index without trusting it.
        await this.rebuild();
      })().catch((error: unknown) => {
        this.logger?.error('conversation index startup failed', { err: error });
        throw error;
      });
    }
    return this.initialization;
  }

  get ready(): Promise<void> {
    return this.initialize();
  }

  async list(): Promise<ConversationSummary[]> {
    await this.initialize();
    if (this.dirty || !this.loaded) await this.rebuild();
    return [...this.cache.values()]
      .map(createConversationSummary)
      .sort((left, right) => left.id.localeCompare(right.id));
  }

  async get(id: string): Promise<ConversationSummary | null> {
    const entries = await this.list();
    return entries.find((entry) => entry.id === id) ?? null;
  }

  /** Manual/internal rebuild used by startup, tests, and index:rebuild. */
  async rebuild(): Promise<ConversationSummary[]> {
    await this.storage.initialize();
    for (;;) {
      const revision = this.revision;
      const ids = await this.storage.listConversationIds();
      const entries: ConversationSummary[] = [];
      for (const id of ids) {
        const result = await this.storage.readResult(id);
        if (result.status === 'ok') {
          entries.push(
            createConversationSummary({
              id,
              title: result.conversation.title,
              createdAt: result.conversation.createdAt,
              updatedAt: result.conversation.updatedAt,
              messageCount: result.conversation.messages.length,
              malformed: false,
            }),
          );
        } else {
          // readResult classified content separately from I/O.  This read is
          // only for optional front-matter metadata; any I/O error propagates.
          const raw = await readFile(this.storage.paths.conversationPath(id), 'utf8');
          entries.push(malformedEntry(id, raw));
        }
      }
      const committed = await ConversationIndex.writeQueues.runExclusive(
        this.queueKey,
        async () => {
          if (revision !== this.revision) return false;
          const serialized = `${JSON.stringify(entries, null, 2)}\n`;
          await atomicWriteFile(this.storage.paths, this.storage.paths.indexPath(), serialized);
          this.cache = new Map(entries.map((entry) => [entry.id, entry]));
          this.loaded = true;
          this.dirty = false;
          await removeFile(this.storage.paths, this.storage.paths.dirtyMarkerPath());
          return true;
        },
      );
      if (committed) return entries.map(createConversationSummary);
      // A canonical mutation won during the scan.  Its dirty revision makes
      // the just-read snapshot ineligible; rescan without sleeping or retry
      // masking a race.
      this.dirty = true;
    }
  }

  async rebuildIndex(): Promise<ConversationSummary[]> {
    return this.rebuild();
  }
}

export async function rebuildConversationIndex(
  storage: ConversationStorage,
): Promise<ConversationSummary[]> {
  const index = new ConversationIndex(storage);
  await index.initialize();
  return index.list();
}
