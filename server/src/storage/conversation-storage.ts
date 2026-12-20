import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  isValidTitle,
  normalizeCanonicalBody,
  parseConversation,
  serializeConversation,
  strictJsonTextError,
  titleFromFirstUserMessage,
  toolNameError,
  isValidTimestamp,
} from '@shared/conversation-format';
import {
  isCanonicalUuid,
  type AssistantBlock,
  type Conversation,
  type ConversationBlock,
  type ReasoningBlock,
  type ToolBlock,
  type UserBlock,
} from '@shared/conversation';

import { AppError } from '../errors/app-error';
import type { Logger } from '../logger';
import { atomicRenameNoReplace, atomicWriteFile, removeFile } from './atomic';
import { KeyedLock } from './lock';
import { StoragePaths } from './paths';

export interface ConversationReadSuccess {
  status: 'ok';
  conversation: Conversation;
}

export interface ConversationReadMalformed {
  status: 'malformed';
  reason: string;
  line: number;
}

export type ConversationReadResult = ConversationReadSuccess | ConversationReadMalformed;

export interface StoredConversation {
  id: string;
  conversation: Conversation;
}

export interface AppendUserResult extends StoredConversation {
  userMessage: UserBlock;
}

export interface AppendTerminalResult extends StoredConversation {
  alreadyPresent: boolean;
}

export interface ToolSidecarReadResult {
  /** Empty for a missing valid sidecar and for fail-closed invalid input. */
  disabledTools: string[];
  /** True means eligibility must disable every tool, never default to []. */
  allToolsDisabled: boolean;
  valid: boolean;
}

export interface ConversationStorageOptions {
  dataDir?: string;
  localUserId?: string;
  paths?: StoragePaths;
  logger?: Logger;
  now?: () => number;
  idFactory?: () => string;
  startedAt?: number;
  /** Derived-index invalidation is deliberately outside the canonical write. */
  onIndexInvalidate?: (
    conversationId: string | null,
    change?: 'changed' | 'deleted',
  ) => Promise<void> | void;
  /** Called after the durable mark and while the conversation lock is held. */
  onDeletionMark?: (conversationId: string) => Promise<void> | void;
}

export interface CreateConversationOptions {
  id?: string;
  /** Internal fixture/adoption use only; the HTTP create route exposes no title. */
  title?: string;
}

export interface AppendTerminalOptions {
  assistant: AssistantBlock;
  reasoning?: ReasoningBlock;
  tools?: readonly ToolBlock[];
  autoTitle?: boolean;
}

const UUID_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MARKDOWN_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.md$/;
const DELETING_FILE =
  /^\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.deleting$/;
const SIDECAR_FILE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.tools\.json$/;
const TEMP_FILE = /^\..+\.[A-Za-z0-9_-]+\.tmp$/;

function errorCode(error: unknown): string | undefined {
  return (error as { code?: unknown })?.code as string | undefined;
}

function isMissing(error: unknown): boolean {
  return errorCode(error) === 'ENOENT';
}

async function exists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

async function ensureDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
}

function isoFromMilliseconds(value: number): string {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError('Storage clock must return non-negative safe-integer milliseconds');
  }
  const iso = new Date(value).toISOString();
  if (!isValidTimestamp(iso)) throw new TypeError('Storage clock produced an invalid timestamp');
  return iso;
}

/**
 * Filesystem-backed canonical conversations for one configured local user.
 * The class is process-local by design; no multi-process locking is claimed.
 */
export class ConversationStorage {
  private static readonly conversationLocks = new KeyedLock();

  readonly paths: StoragePaths;
  readonly localUserId: string;
  private readonly logger: Logger | undefined;
  private readonly now: () => number;
  private readonly idFactory: () => string;
  private readonly startedAt: number;
  private onIndexInvalidate: ConversationStorageOptions['onIndexInvalidate'];
  private onDeletionMark: ConversationStorageOptions['onDeletionMark'];
  private readonly autoTitleDisabled = new Set<string>();
  private initialization: Promise<void> | null = null;

  constructor(options: ConversationStorageOptions = {}) {
    this.paths =
      options.paths ??
      new StoragePaths(
        options.dataDir ?? './data',
        options.localUserId ?? '00000000-0000-0000-0000-000000000000',
      );
    this.localUserId = this.paths.localUserId;
    this.logger = options.logger;
    this.now = options.now ?? Date.now;
    this.idFactory = options.idFactory ?? randomUUID;
    this.startedAt = options.startedAt ?? this.now();
    this.onIndexInvalidate = options.onIndexInvalidate;
    this.onDeletionMark = options.onDeletionMark;
  }

  /** Attach the derived index without making canonical storage depend on it. */
  setIndexInvalidator(invalidator: ConversationStorageOptions['onIndexInvalidate']): void {
    this.onIndexInvalidate = invalidator;
  }

  /** Register the process-local active-generation deletion barrier hook. */
  setDeletionMarkHandler(handler: ConversationStorageOptions['onDeletionMark']): void {
    this.onDeletionMark = handler;
  }

  /** Initializes once; every public operation waits for this before requests. */
  initialize(): Promise<void> {
    if (this.initialization === null) {
      this.initialization = this.startup().catch((error: unknown) => {
        this.logger?.error('conversation storage startup failed', { err: error });
        throw error;
      });
    }
    return this.initialization;
  }

  get ready(): Promise<void> {
    return this.initialize();
  }

  private async notifyIndex(
    conversationId: string | null,
    change: 'changed' | 'deleted' = 'changed',
  ): Promise<void> {
    try {
      await this.onIndexInvalidate?.(conversationId, change);
    } catch (error) {
      // The Markdown is canonical.  A derived-index failure must not turn a
      // committed canonical mutation into a false rollback or data loss.
      this.logger?.error('derived conversation index update failed', { err: error });
    }
  }

  async withConversationLock<T>(
    conversationId: string,
    operation: () => Promise<T> | T,
  ): Promise<T> {
    if (!isCanonicalUuid(conversationId)) throw AppError.notFound('Conversation not found');
    await this.initialize();
    return ConversationStorage.conversationLocks.runExclusive(
      `${this.paths.dataDir}\0${this.paths.lockKey(conversationId)}`,
      operation,
    );
  }

  /** Internal lock-held read; callers must hold withConversationLock. */
  async readResultLocked(conversationId: string): Promise<ConversationReadResult> {
    const mark = this.paths.deletionMarkPath(conversationId);
    if (await exists(mark)) throw AppError.notFound('Conversation not found');
    const target = this.paths.conversationPath(conversationId);
    let bytes: Buffer;
    try {
      bytes = await readFile(target);
    } catch (error) {
      if (isMissing(error)) throw AppError.notFound('Conversation not found');
      throw error;
    }
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return { status: 'malformed', reason: 'Conversation is not valid UTF-8', line: 1 };
    }
    const parsed = parseConversation(text);
    return parsed.ok
      ? { status: 'ok', conversation: parsed.value }
      : { status: 'malformed', reason: parsed.reason, line: parsed.line };
  }

  async readLocked(conversationId: string): Promise<Conversation> {
    const result = await this.readResultLocked(conversationId);
    if (result.status === 'malformed') {
      this.logger?.warn('malformed conversation read rejected', {
        conversationId,
        line: result.line,
      });
      throw AppError.conversationMalformed();
    }
    return result.conversation;
  }

  async read(conversationId: string): Promise<StoredConversation> {
    return this.withConversationLock(conversationId, async () => ({
      id: conversationId,
      conversation: await this.readLocked(conversationId),
    }));
  }

  async readResult(conversationId: string): Promise<ConversationReadResult> {
    return this.withConversationLock(conversationId, () => this.readResultLocked(conversationId));
  }

  async createConversation(options: CreateConversationOptions = {}): Promise<StoredConversation> {
    const id = options.id ?? this.idFactory();
    if (!isCanonicalUuid(id)) throw new TypeError('Conversation id must be a canonical UUID');
    const title = options.title ?? 'New conversation';
    if (!isValidTitle(title)) throw AppError.validation('Invalid conversation title');
    return this.withConversationLock(id, async () => {
      if (
        (await exists(this.paths.conversationPath(id))) ||
        (await exists(this.paths.deletionMarkPath(id)))
      ) {
        throw AppError.notFound('Conversation could not be created');
      }
      const timestamp = isoFromMilliseconds(this.now());
      const conversation: Conversation = {
        formatVersion: 1,
        title,
        createdAt: timestamp,
        updatedAt: timestamp,
        messages: [],
      };
      await atomicWriteFile(
        this.paths,
        this.paths.conversationPath(id),
        serializeConversation(conversation),
      );
      await this.notifyIndex(id);
      return { id, conversation };
    });
  }

  async create(options: CreateConversationOptions = {}): Promise<StoredConversation> {
    return this.createConversation(options);
  }

  /** Lock-held user append used by the generation submission critical section. */
  async appendUserMessageLocked(
    conversationId: string,
    content: string,
    messageId = this.idFactory(),
  ): Promise<AppendUserResult> {
    if (!isCanonicalUuid(messageId))
      throw new TypeError('User message id must be a canonical UUID');
    const current = await this.readLocked(conversationId);
    if (current.messages.some((message) => message.id === messageId)) {
      throw new TypeError('Message id is already present');
    }
    let body: string;
    try {
      body = normalizeCanonicalBody(content);
    } catch {
      throw AppError.validation('Message body must be Unicode-scalar text');
    }
    const userMessage: UserBlock = { type: 'user', id: messageId, body };
    const next: Conversation = {
      ...current,
      updatedAt: isoFromMilliseconds(this.now()),
      messages: [...current.messages, userMessage],
    };
    await atomicWriteFile(
      this.paths,
      this.paths.conversationPath(conversationId),
      serializeConversation(next),
    );
    await this.notifyIndex(conversationId);
    return { id: conversationId, conversation: next, userMessage };
  }

  async appendUserMessage(conversationId: string, content: string): Promise<AppendUserResult> {
    return this.withConversationLock(conversationId, () =>
      this.appendUserMessageLocked(conversationId, content),
    );
  }

  /**
   * Append one terminal group in one atomic mutation.  Tool blocks precede
   * optional reasoning and then their parent, as required by ADR-0001 §6.
   */
  async appendTerminalLocked(
    conversationId: string,
    options: AppendTerminalOptions,
  ): Promise<AppendTerminalResult> {
    const current = await this.readLocked(conversationId);
    const assistant = options.assistant;
    const tools = options.tools ?? [];
    const reasoning = options.reasoning;
    if (reasoning !== undefined && reasoning.id !== assistant.id) {
      throw new TypeError('Reasoning and assistant ids must match');
    }
    for (const tool of tools) {
      if (tool.assistantId !== assistant.id) {
        throw new TypeError('Tool parent id does not match assistant');
      }
    }
    const normalizeBlock = <T extends ConversationBlock>(block: T): T => ({
      ...block,
      body: normalizeCanonicalBody(block.body),
    });
    const normalizedTools = tools.map(normalizeBlock);
    const normalizedReasoning = reasoning === undefined ? undefined : normalizeBlock(reasoning);
    const normalizedAssistant = normalizeBlock(assistant);
    const existing = current.messages.find(
      (message) => message.type === 'assistant' && message.id === assistant.id,
    );
    if (existing !== undefined) {
      // A repeated terminal notification is idempotent only for the same
      // canonical group.  Never append a second parent or rewrite a conflict.
      const existingGroup = current.messages.filter(
        (message) =>
          (message.type === 'tool' && message.assistantId === assistant.id) ||
          (message.type === 'reasoning' && message.id === assistant.id) ||
          (message.type === 'assistant' && message.id === assistant.id),
      );
      const requestedGroup: ConversationBlock[] = [
        ...normalizedTools,
        ...(normalizedReasoning === undefined ? [] : [normalizedReasoning]),
        normalizedAssistant,
      ];
      if (!isDeepStrictEqual(existingGroup, requestedGroup)) {
        throw AppError.internal('Canonical terminal group conflict');
      }
      return { id: conversationId, conversation: current, alreadyPresent: true };
    }

    let title = current.title;
    if (
      options.autoTitle !== false &&
      assistant.status === 'complete' &&
      !this.autoTitleDisabled.has(conversationId)
    ) {
      const firstUser = current.messages.find((message) => message.type === 'user');
      if (firstUser?.type === 'user' && current.title === 'New conversation') {
        title = titleFromFirstUserMessage(firstUser.body);
      }
    }
    const next: Conversation = {
      ...current,
      title,
      updatedAt: isoFromMilliseconds(this.now()),
      messages: [
        ...current.messages,
        ...normalizedTools,
        ...(normalizedReasoning === undefined ? [] : [normalizedReasoning]),
        normalizedAssistant,
      ],
    };
    // Serializer validation is the final writer-admission/grouping gate before
    // the single atomic rename.  No active/pending tool representation exists.
    const serialized = serializeConversation(next);
    await atomicWriteFile(this.paths, this.paths.conversationPath(conversationId), serialized);
    await this.notifyIndex(conversationId);
    return { id: conversationId, conversation: next, alreadyPresent: false };
  }

  async appendTerminal(
    conversationId: string,
    options: AppendTerminalOptions,
  ): Promise<AppendTerminalResult> {
    return this.withConversationLock(conversationId, () =>
      this.appendTerminalLocked(conversationId, options),
    );
  }

  async renameConversationLocked(
    conversationId: string,
    title: string,
  ): Promise<StoredConversation> {
    if (!isValidTitle(title)) throw AppError.validation('Invalid conversation title');
    const current = await this.readLocked(conversationId);
    const next: Conversation = {
      ...current,
      title,
      updatedAt: isoFromMilliseconds(this.now()),
    };
    await atomicWriteFile(
      this.paths,
      this.paths.conversationPath(conversationId),
      serializeConversation(next),
    );
    this.autoTitleDisabled.add(conversationId);
    await this.notifyIndex(conversationId);
    return { id: conversationId, conversation: next };
  }

  async renameConversation(conversationId: string, title: string): Promise<StoredConversation> {
    return this.withConversationLock(conversationId, () =>
      this.renameConversationLocked(conversationId, title),
    );
  }

  /** Fail-closed deletion: mark -> active-operation hook -> mark unlink -> sidecar -> index. */
  async deleteConversationLocked(conversationId: string): Promise<void> {
    const canonical = this.paths.conversationPath(conversationId);
    const mark = this.paths.deletionMarkPath(conversationId);
    if (!(await exists(canonical))) {
      if (await exists(mark)) return this.resumeDeletionMark(conversationId);
      throw AppError.notFound('Conversation not found');
    }
    if (await exists(mark)) throw AppError.internal('Conflicting conversation deletion mark');
    // No parse here: deleting a malformed conversation is explicitly allowed.
    await atomicRenameNoReplace(this.paths, canonical, mark);
    try {
      await this.onDeletionMark?.(conversationId);
      await removeFile(this.paths, mark, false);
      await removeFile(this.paths, this.paths.toolSidecarPath(conversationId));
      await this.notifyIndex(conversationId, 'deleted');
    } catch (error) {
      // The mark remains whenever any later step fails, so startup resumes
      // deletion instead of resurrecting the parent.
      this.logger?.error('conversation deletion requires startup resumption', {
        conversationId,
        err: error,
      });
      throw error;
    }
  }

  async deleteConversation(conversationId: string): Promise<void> {
    return this.withConversationLock(conversationId, () =>
      this.deleteConversationLocked(conversationId),
    );
  }

  private async resumeDeletionMark(conversationId: string): Promise<void> {
    await removeFile(this.paths, this.paths.deletionMarkPath(conversationId), false);
    await removeFile(this.paths, this.paths.toolSidecarPath(conversationId));
    await this.notifyIndex(conversationId, 'deleted');
  }

  /** Read sidecar schema without ever trusting it for orphan cleanup. */
  async readToolSidecarLocked(conversationId: string): Promise<ToolSidecarReadResult> {
    // Parent existence/non-deletion/validity is the first condition.
    await this.readLocked(conversationId);
    const target = this.paths.toolSidecarPath(conversationId);
    let text: string;
    try {
      text = await readFile(target, 'utf8');
    } catch (error) {
      if (isMissing(error)) return { disabledTools: [], allToolsDisabled: false, valid: true };
      this.logger?.error('conversation tool sidecar read failed closed', { conversationId });
      return { disabledTools: [], allToolsDisabled: true, valid: false };
    }
    const invalid = (): ToolSidecarReadResult => {
      this.logger?.warn('invalid conversation tool sidecar; all tools disabled', {
        conversationId,
      });
      return { disabledTools: [], allToolsDisabled: true, valid: false };
    };
    try {
      const strictError = strictJsonTextError(text);
      if (strictError !== null) return invalid();
      const value = JSON.parse(text) as unknown;
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return invalid();
      const record = value as Record<string, unknown>;
      if (Object.keys(record).length !== 1 || !Array.isArray(record.disabledTools))
        return invalid();
      const names = record.disabledTools;
      const seen = new Set<string>();
      for (const name of names) {
        if (toolNameError(name) !== null || seen.has(name as string)) return invalid();
        seen.add(name as string);
      }
      return { disabledTools: [...names] as string[], allToolsDisabled: false, valid: true };
    } catch {
      return invalid();
    }
  }

  async readToolSidecar(conversationId: string): Promise<ToolSidecarReadResult> {
    return this.withConversationLock(conversationId, () =>
      this.readToolSidecarLocked(conversationId),
    );
  }

  /** Validated canonical ids only; marks, sidecars, temps, and unknown names are excluded. */
  async listConversationIds(): Promise<string[]> {
    await this.initialize();
    const entries = await readdir(this.paths.chatsDirectory(), { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile())
      .map((entry) => MARKDOWN_FILE.exec(entry.name)?.[1])
      .filter((id): id is string => id !== undefined)
      .sort();
  }

  private async startup(): Promise<void> {
    await ensureDirectory(this.paths.dataDir);
    await ensureDirectory(this.paths.userDirectory());
    await ensureDirectory(this.paths.chatsDirectory());
    await ensureDirectory(this.paths.indexDirectory());
    // Phase 3 startup order: non-evidence temp sweep, read-only inventory,
    // validated mark resumption, then validated orphan-sidecar removal.
    await this.cleanupTempFiles();
    const entries = await readdir(this.paths.chatsDirectory(), { withFileTypes: true });
    const canonical = new Set<string>();
    const marks = new Set<string>();
    for (const entry of entries) {
      const markdown = MARKDOWN_FILE.exec(entry.name);
      const mark = DELETING_FILE.exec(entry.name);
      if (markdown?.[1] !== undefined && entry.isFile()) canonical.add(markdown[1]);
      if (mark?.[1] !== undefined) marks.add(mark[1]);
    }
    // This is the read-only abort pass.  No mark or sidecar is removed before
    // every recognized group has been classified.
    for (const id of marks) {
      if (canonical.has(id)) {
        throw new Error('Canonical Markdown and deletion mark coexist; startup aborted');
      }
    }
    // Complete the read-only canonical inventory before removing any mark or
    // sidecar. Malformed content is a classified, isolated conversation (not
    // a startup I/O abort); unreadable/missing-during-inventory I/O aborts
    // before the mutation pass and preserves every deletion artifact.
    for (const id of [...canonical].sort()) {
      const result = await this.readResultLocked(id);
      if (result.status === 'malformed') {
        this.logger?.warn('malformed conversation isolated during startup inventory', {
          conversationId: id,
          line: result.line,
        });
      }
    }
    for (const id of [...marks].sort()) {
      await this.resumeDeletionMark(id);
    }
    const afterMarks = await readdir(this.paths.chatsDirectory(), { withFileTypes: true });
    const remainingCanonical = new Set<string>();
    const remainingMarks = new Set<string>();
    for (const entry of afterMarks) {
      const markdown = MARKDOWN_FILE.exec(entry.name);
      const mark = DELETING_FILE.exec(entry.name);
      if (markdown?.[1] !== undefined && entry.isFile()) remainingCanonical.add(markdown[1]);
      if (mark?.[1] !== undefined) remainingMarks.add(mark[1]);
    }
    for (const entry of afterMarks) {
      const match = SIDECAR_FILE.exec(entry.name);
      const id = match?.[1];
      if (id === undefined) continue;
      if (!remainingCanonical.has(id) && !remainingMarks.has(id)) {
        // Orphan removal is based only on the validated filename/ownership;
        // invalid JSON is deliberately never read or preserved.
        await removeFile(this.paths, this.paths.toolSidecarPath(id), false);
      }
    }
  }

  /** Remove only old, recognized atomic temp files; all other names survive. */
  async cleanupTempFiles(): Promise<void> {
    const sweep = async (directory: string, topLevel = false): Promise<void> => {
      let entries;
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch (error) {
        if (isMissing(error) && topLevel) return;
        throw error;
      }
      for (const entry of entries) {
        const target = path.join(directory, entry.name);
        // Assert every path before every filesystem operation, including
        // cleanup of names that came from readdir rather than a request.
        this.paths.assertInside(target);
        if (entry.isSymbolicLink()) {
          this.logger?.warn('ignored symbolic link during storage startup');
          continue;
        }
        if (entry.isDirectory()) {
          if (topLevel && entry.name !== '_system' && !UUID_FILE.test(entry.name)) {
            this.logger?.warn('ignored unknown top-level data entry');
            continue;
          }
          await sweep(target);
          continue;
        }
        // Top-level non-directory entries are outside the recognized storage
        // groups and are never deleted by the startup sweep.
        if (topLevel || !entry.isFile() || !TEMP_FILE.test(entry.name)) continue;
        const metadata = await stat(target);
        if (metadata.mtimeMs < this.startedAt) {
          await removeFile(this.paths, target, false);
        }
      }
    };
    await sweep(this.paths.dataDir, true);
  }
}

/** Convenience factory for scripts and tests. */
export function createConversationStorage(
  dataDir: string,
  localUserId: string,
  options: Omit<ConversationStorageOptions, 'dataDir' | 'localUserId'> = {},
): ConversationStorage {
  return new ConversationStorage({ ...options, dataDir, localUserId });
}
