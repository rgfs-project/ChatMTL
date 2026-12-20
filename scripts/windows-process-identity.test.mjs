import { describe, expect, it, vi } from 'vitest';

import {
  ProcessIdentityError,
  cleanupWindowsProcessTree,
  createSpawnExpectation,
  createWindowsProcessTracker,
  windowsTicksFromUnixMs,
} from './windows-process-identity.mjs';

const EXEC_PATH = 'C:\\node\\node.exe';
const ARGS = ['--watch', '--import', 'tsx', 'server/src/index.ts'];
const ROOT_COMMAND = `${EXEC_PATH} ${ARGS.join(' ')}`;
const DESCENDANT_COMMAND = 'C:\\node\\node.exe --import tsx server/src/index.ts';

function expectation(overrides = {}) {
  return createSpawnExpectation({
    rootPid: 42,
    parentPid: 100,
    execPath: EXEC_PATH,
    args: ARGS,
    notBeforeTicks: '50',
    notAfterTicks: '200',
    ...overrides,
  });
}

function rootRow(overrides = {}) {
  return {
    processId: 42,
    parentProcessId: 100,
    name: 'node.exe',
    commandLine: ROOT_COMMAND,
    creationTicks: '100',
    ...overrides,
  };
}

function descendantRow(overrides = {}) {
  return {
    processId: 50,
    parentProcessId: 42,
    name: 'node.exe',
    commandLine: DESCENDANT_COMMAND,
    creationTicks: '150',
    ...overrides,
  };
}

function validRows() {
  return [rootRow(), descendantRow()];
}

function trackerFor(readProcesses, spawnExpectation = expectation()) {
  return createWindowsProcessTracker({ expectation: spawnExpectation, readProcesses });
}

function killRecorder(handler = () => ({ status: 0 })) {
  const calls = [];
  const kill = vi.fn((pid, tree, timeoutMs) => {
    calls.push({ pid, tree, timeoutMs });
    return handler(pid, tree, calls);
  });
  return { kill, calls };
}

function cleanupOptions(tracker, kill) {
  return {
    tracker,
    kill,
    timeoutMs: 1_000,
    sleep: () => Promise.resolve(),
    onLog: () => {},
  };
}

function killTargets(calls) {
  return calls.map(({ pid, tree }) => ({ pid, tree }));
}

describe('Windows spawn identity validation', () => {
  it('uses the Windows tick epoch correctly', () => {
    expect(windowsTicksFromUnixMs(0)).toBe('621355968000000000');
  });

  it.each([
    ['wrong parent PID', rootRow({ parentProcessId: 999 })],
    ['wrong executable name', rootRow({ name: 'other.exe' })],
    [
      'wrong executable path with the same name',
      rootRow({ commandLine: 'D:\\other\\node.exe --watch --import tsx server/src/index.ts' }),
    ],
    [
      'wrong saved argument',
      rootRow({ commandLine: 'C:\\node\\node.exe --watch --import tsx other.ts' }),
    ],
    ['extra command-line argument', rootRow({ commandLine: `${ROOT_COMMAND} --extra` })],
    ['creation after the spawn window', rootRow({ creationTicks: '999' })],
    ['creation before the spawn window', rootRow({ creationTicks: '49' })],
    ['ambiguous command-line quoting', rootRow({ commandLine: `"${ROOT_COMMAND}` })],
  ])('rejects %s on first capture with zero kill calls', async (_label, candidate) => {
    const tracker = trackerFor(() => [candidate, descendantRow()]);
    const { kill, calls } = killRecorder();

    await expect(cleanupWindowsProcessTree(cleanupOptions(tracker, kill))).rejects.toThrow(
      ProcessIdentityError,
    );
    expect(calls).toEqual([]);
  });

  it('rejects an absent first root without adopting its descendants or killing', async () => {
    const tracker = trackerFor(() => [descendantRow()]);
    const { kill, calls } = killRecorder();

    await expect(cleanupWindowsProcessTree(cleanupOptions(tracker, kill))).rejects.toThrow(
      /absent on first capture/,
    );
    expect(calls).toEqual([]);
  });

  it('accepts normal Windows quoting for the executable and arguments', async () => {
    const quotedExec = 'C:\\Program Files\\node\\node.exe';
    const quotedExpectation = expectation({ execPath: quotedExec });
    const quotedCommand = `"${quotedExec}" "--watch" "--import" "tsx" "server/src/index.ts"`;
    let rows = [rootRow({ commandLine: quotedCommand })];
    const tracker = trackerFor(() => rows, quotedExpectation);
    const { kill, calls } = killRecorder((_pid, tree) => {
      if (tree) rows = [];
      return { status: 0 };
    });

    await cleanupWindowsProcessTree(cleanupOptions(tracker, kill));
    expect(killTargets(calls)).toEqual([{ pid: 42, tree: true }]);
  });
});

describe('Windows identity reuse safety', () => {
  it('does not kill a replacement root reused after a valid capture', async () => {
    const snapshots = [validRows(), [rootRow({ creationTicks: '120' }), descendantRow()]];
    const tracker = trackerFor(() => snapshots.shift() ?? []);
    tracker.capture();
    const { kill, calls } = killRecorder();

    await expect(cleanupWindowsProcessTree(cleanupOptions(tracker, kill))).rejects.toThrow(
      /root identity changed|replacement root/,
    );
    expect(calls).toEqual([]);
  });

  it('does not adopt a root that reappears after verified exit', async () => {
    let rows = validRows();
    const tracker = trackerFor(() => rows);
    tracker.capture();
    rows = [descendantRow()];
    tracker.capture();
    rows = validRows();
    const { kill, calls } = killRecorder();

    await expect(cleanupWindowsProcessTree(cleanupOptions(tracker, kill))).rejects.toThrow(
      /root PID reappeared after verified exit/,
    );
    expect(calls).toEqual([]);
  });

  it('does not kill a reused descendant after the verified root exits', async () => {
    let rows = validRows();
    const tracker = trackerFor(() => rows);
    tracker.capture();
    rows = [descendantRow({ creationTicks: '160' })];
    const { kill, calls } = killRecorder();

    const result = await cleanupWindowsProcessTree(cleanupOptions(tracker, kill));
    expect(result.reusedCount).toBe(1);
    expect(calls).toEqual([]);
  });

  it('closes cleanup instead of adopting a descendant replacement while root lives', async () => {
    let rows = validRows();
    const tracker = trackerFor(() => rows);
    tracker.capture();
    rows = [rootRow(), descendantRow({ creationTicks: '160' })];
    const { kill, calls } = killRecorder();

    await expect(cleanupWindowsProcessTree(cleanupOptions(tracker, kill))).rejects.toThrow(
      /descendant PID 50 changed identity/,
    );
    expect(calls).toEqual([]);
  });

  it('never adopts new descendants appearing after the verified root exits', async () => {
    let rows = validRows();
    const tracker = trackerFor(() => rows);
    tracker.capture();
    rows = [descendantRow({ processId: 60, creationTicks: '160' })];
    const { kill, calls } = killRecorder();

    await cleanupWindowsProcessTree(cleanupOptions(tracker, kill));
    expect(calls).toEqual([]);
  });
});

describe('Windows cleanup kill behavior', () => {
  it('uses exact leaf-first individual fallback when tree taskkill fails', async () => {
    let rows = validRows();
    const tracker = trackerFor(() => rows);
    const { kill, calls } = killRecorder((pid, tree) => {
      if (tree) return { status: 1 };
      rows = rows.filter((row) => row.processId !== pid);
      return { status: 0 };
    });

    await cleanupWindowsProcessTree(cleanupOptions(tracker, kill));
    expect(killTargets(calls)).toEqual([
      { pid: 42, tree: true },
      { pid: 50, tree: false },
      { pid: 42, tree: false },
    ]);
  });

  it('cleans a positively identified valid root and tree', async () => {
    let rows = validRows();
    const tracker = trackerFor(() => rows);
    const { kill, calls } = killRecorder((_pid, tree) => {
      if (tree) rows = [];
      return { status: 0 };
    });

    const result = await cleanupWindowsProcessTree(cleanupOptions(tracker, kill));
    expect(result.verified).toBe(true);
    expect(killTargets(calls)).toEqual([{ pid: 42, tree: true }]);
  });
});
