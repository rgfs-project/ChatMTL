/** Fail-closed Windows process identity tracking with injectable OS adapters. */

const WINDOWS_TICKS_AT_UNIX_EPOCH = 621355968000000000n;

export class ProcessIdentityError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ProcessIdentityError';
  }
}

function identityFail(message) {
  throw new ProcessIdentityError(message);
}

function ticks(value, label) {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    identityFail(`${label} must be an unsigned integer tick string`);
  }
  return BigInt(value);
}

export function windowsTicksFromUnixMs(milliseconds) {
  if (!Number.isFinite(milliseconds)) {
    identityFail('Unix milliseconds must be finite');
  }
  return (BigInt(Math.trunc(milliseconds)) * 10_000n + WINDOWS_TICKS_AT_UNIX_EPOCH).toString();
}

function normalizeWindowsPath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value) {
    identityFail('Windows executable path is empty or ambiguous');
  }
  const path = value.replaceAll('/', '\\');
  let prefix;
  let rest;
  if (/^[A-Za-z]:\\/.test(path)) {
    prefix = path.slice(0, 3).toLowerCase();
    rest = path.slice(3);
  } else if (path.startsWith('\\\\')) {
    prefix = '\\\\';
    rest = path.slice(2);
  } else {
    identityFail(`absolute Windows executable path required: ${value}`);
  }

  const segments = [];
  for (const segment of rest.split('\\')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (segments.length === 0) identityFail(`executable path escapes its root: ${value}`);
      segments.pop();
      continue;
    }
    if (/[<>:"|?*]/.test(segment) || segment.endsWith(' ') || segment.endsWith('.')) {
      identityFail(`ambiguous Windows executable path segment: ${segment}`);
    }
    segments.push(segment);
  }
  if (segments.length === 0 || (prefix === '\\\\' && segments.length < 2)) {
    identityFail(`incomplete Windows executable path: ${value}`);
  }
  return `${prefix}${segments.join('\\')}`.toLowerCase();
}

/** Parse normal Windows C-runtime quoting; reject ambiguous quote constructs. */
export function parseWindowsCommandLine(commandLine) {
  if (
    typeof commandLine !== 'string' ||
    commandLine.length === 0 ||
    commandLine.includes('\0') ||
    commandLine.includes('\r') ||
    commandLine.includes('\n')
  ) {
    identityFail('Windows command line is empty or contains control characters');
  }
  const args = [];
  let current = '';
  let started = false;
  let quoted = false;
  let index = 0;

  while (index < commandLine.length) {
    const character = commandLine[index];
    if (!quoted && /\s/.test(character)) {
      if (started) {
        args.push(current);
        current = '';
        started = false;
      }
      index += 1;
      continue;
    }

    if (character === '\\') {
      let count = 0;
      while (commandLine[index] === '\\') {
        count += 1;
        index += 1;
      }
      if (commandLine[index] === '"') {
        current += '\\'.repeat(Math.floor(count / 2));
        if (count % 2 === 1) {
          current += '"';
          started = true;
          index += 1;
          continue;
        }
        if (quoted && commandLine[index + 1] === '"') {
          identityFail('ambiguous consecutive quotes in Windows command line');
        }
        quoted = !quoted;
        started = true;
        index += 1;
        continue;
      }
      current += '\\'.repeat(count);
      started = true;
      continue;
    }

    if (character === '"') {
      if (quoted && commandLine[index + 1] === '"') {
        identityFail('ambiguous consecutive quotes in Windows command line');
      }
      quoted = !quoted;
      started = true;
      index += 1;
      continue;
    }

    current += character;
    started = true;
    index += 1;
  }

  if (quoted) identityFail('unbalanced quote in Windows command line');
  if (started) args.push(current);
  return args;
}

export function createSpawnExpectation({
  rootPid,
  parentPid,
  execPath,
  args,
  notBeforeTicks,
  notAfterTicks,
}) {
  if (!Number.isInteger(rootPid) || rootPid <= 0 || !Number.isInteger(parentPid) || parentPid < 0) {
    identityFail('spawn root and parent PIDs must be positive integers');
  }
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string' || arg.length === 0)) {
    identityFail('spawn arguments must be non-empty strings');
  }
  const before = ticks(notBeforeTicks, 'spawn window start');
  const after = ticks(notAfterTicks, 'spawn window end');
  if (before > after) identityFail('spawn creation window is inverted');

  const executablePath = normalizeWindowsPath(execPath);
  return {
    rootPid,
    parentPid,
    executablePath,
    executableName: executablePath.split('\\').at(-1),
    args: [...args],
    notBeforeTicks: before.toString(),
    notAfterTicks: after.toString(),
  };
}

function validateRootCandidate(candidate, expectation) {
  if (candidate.processId !== expectation.rootPid) {
    return { ok: false, reason: 'PID does not match the spawn' };
  }
  if (candidate.parentProcessId !== expectation.parentPid) {
    return { ok: false, reason: 'parent PID does not match the spawning process' };
  }
  if (candidate.name.toLowerCase() !== expectation.executableName) {
    return { ok: false, reason: 'executable name does not match process.execPath' };
  }

  const created = ticks(candidate.creationTicks, 'candidate creation ticks');
  if (created < BigInt(expectation.notBeforeTicks) || created > BigInt(expectation.notAfterTicks)) {
    return { ok: false, reason: 'creation time is outside the spawn window' };
  }

  let argv;
  try {
    argv = parseWindowsCommandLine(candidate.commandLine);
  } catch (error) {
    return { ok: false, reason: `ambiguous command line: ${error.message}` };
  }
  if (argv.length !== expectation.args.length + 1) {
    return { ok: false, reason: 'command-line argument count does not match the spawn' };
  }

  let executablePath;
  try {
    executablePath = normalizeWindowsPath(argv[0]);
  } catch (error) {
    return { ok: false, reason: `ambiguous executable path: ${error.message}` };
  }
  if (executablePath !== expectation.executablePath) {
    return { ok: false, reason: 'normalized executable path does not match process.execPath' };
  }
  for (let index = 0; index < expectation.args.length; index += 1) {
    if (argv[index + 1] !== expectation.args[index]) {
      return { ok: false, reason: `argument ${index + 1} does not match the saved spawn args` };
    }
  }
  return { ok: true };
}

function sameProcessIdentity(left, right) {
  return (
    left.processId === right.processId &&
    left.parentProcessId === right.parentProcessId &&
    left.creationTicks === right.creationTicks &&
    left.name === right.name &&
    (left.commandLine ?? null) === (right.commandLine ?? null)
  );
}

function findVerifiedTree(rows, rootIdentity) {
  const root = rows.find((row) => row.processId === rootIdentity.processId);
  if (root === undefined || !sameProcessIdentity(root, rootIdentity)) {
    identityFail('verified root is absent from the current snapshot');
  }
  const byParent = new Map();
  for (const row of rows) {
    const children = byParent.get(row.parentProcessId) ?? [];
    children.push(row);
    byParent.set(row.parentProcessId, children);
  }

  const descendants = [];
  const seen = new Set([rootIdentity.processId]);
  const queue = [{ processId: rootIdentity.processId, depth: 0 }];
  while (queue.length > 0) {
    const current = queue.shift();
    for (const child of byParent.get(current.processId) ?? []) {
      if (seen.has(child.processId)) continue;
      seen.add(child.processId);
      const record = { ...child, depth: current.depth + 1 };
      descendants.push(record);
      queue.push({ processId: child.processId, depth: current.depth + 1 });
    }
  }
  return descendants;
}

export function createWindowsProcessTracker({ expectation, readProcesses }) {
  let rootIdentity = null;
  let rootExited = false;
  let fault = null;
  const descendants = new Map();

  function assertHealthy() {
    if (fault !== null) throw fault;
  }

  function fail(message) {
    fault = new ProcessIdentityError(message);
    throw fault;
  }

  function rememberDescendants(rows) {
    // This is called only after the root has been positively validated in this
    // same snapshot. PID-only root selection is never sufficient here.
    for (const record of findVerifiedTree(rows, rootIdentity)) {
      const previous = descendants.get(record.processId);
      if (previous !== undefined && !sameProcessIdentity(previous, record)) {
        fail(`descendant PID ${record.processId} changed identity; cleanup closed`);
      }
      descendants.set(record.processId, record);
    }
  }

  function records() {
    assertHealthy();
    return rootIdentity === null
      ? [...descendants.values()]
      : [{ ...rootIdentity, depth: 0 }, ...descendants.values()];
  }

  return {
    capture(timeoutMs = 10_000) {
      assertHealthy();
      let rows;
      try {
        rows = readProcesses(timeoutMs);
      } catch (error) {
        fault = error;
        throw fault;
      }
      const candidate = rows.find((row) => row.processId === expectation.rootPid);

      if (rootIdentity === null) {
        if (candidate === undefined) {
          fail('spawned root is absent on first capture; no identity or descendants adopted');
        }
        const validation = validateRootCandidate(candidate, expectation);
        if (!validation.ok) {
          fail(`spawned root failed identity validation: ${validation.reason}`);
        }
        rootIdentity = { ...candidate, depth: 0 };
        rememberDescendants(rows);
        return { rows, root: rootIdentity, rootExited: false };
      }

      if (candidate !== undefined) {
        if (rootExited) {
          fail('root PID reappeared after verified exit; replacement root not adopted');
        }
        const validation = validateRootCandidate(candidate, expectation);
        if (!validation.ok || !sameProcessIdentity(rootIdentity, candidate)) {
          fail('established root identity changed; replacement root not adopted');
        }
        rememberDescendants(rows);
        return { rows, root: rootIdentity, rootExited: false };
      }

      // Once the verified root exits, freeze the descendant set. Later rows are
      // used only to check previously recorded exact identities, never to adopt.
      rootExited = true;
      return { rows, root: null, rootExited: true };
    },
    records,
    rootIdentity() {
      assertHealthy();
      return rootIdentity;
    },
    canTreeKill() {
      assertHealthy();
      return rootIdentity !== null && !rootExited;
    },
    survivingIdentities(rows) {
      assertHealthy();
      const survivors = [];
      const reused = [];
      for (const record of records()) {
        const current = rows.find((row) => row.processId === record.processId);
        if (current === undefined) continue;
        if (sameProcessIdentity(record, current)) {
          survivors.push(record);
        } else {
          reused.push(record);
        }
      }
      return { survivors, reused };
    },
    exactRecord(record, rows) {
      assertHealthy();
      const established = records().find(
        (candidate) =>
          candidate.processId === record.processId && sameProcessIdentity(candidate, record),
      );
      if (established === undefined) return null;
      const current = rows.find((row) => row.processId === record.processId);
      return current !== undefined && sameProcessIdentity(established, current)
        ? established
        : null;
    },
  };
}

async function defaultSleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export async function cleanupWindowsProcessTree({
  tracker,
  kill,
  timeoutMs = 15_000,
  now = Date.now,
  sleep = defaultSleep,
  onLog = () => {},
}) {
  const deadline = now() + timeoutMs;
  function remaining() {
    const value = deadline - now();
    if (value <= 0) identityFail('Windows cleanup exceeded its absolute deadline');
    return value;
  }

  tracker.capture(remaining());
  if (tracker.canTreeKill()) {
    try {
      const result = await kill(tracker.rootIdentity().processId, true, remaining());
      if (result?.error || result?.status !== 0) {
        onLog('verify:dev: root tree taskkill failed; using exact-identity fallback');
      }
    } catch (error) {
      onLog(`verify:dev: root tree taskkill failed; using exact-identity fallback: ${error}`);
    }
  }

  while (true) {
    const { rows } = tracker.capture(remaining());
    const { survivors, reused } = tracker.survivingIdentities(rows);
    if (survivors.length === 0) {
      onLog(
        `verify:dev: cleanup verified ${tracker.records().length} recorded process identities` +
          (reused.length > 0 ? `; left ${reused.length} reused PID(s) untouched` : ''),
      );
      return { verified: true, reusedCount: reused.length };
    }

    survivors.sort((left, right) => right.depth - left.depth);
    for (const record of survivors) {
      const freshRows = tracker.capture(remaining()).rows;
      const exact = tracker.exactRecord(record, freshRows);
      if (exact === null) continue;
      try {
        const result = await kill(exact.processId, false, remaining());
        if (result?.error || result?.status !== 0) {
          onLog(`verify:dev: individual taskkill for PID ${exact.processId} did not succeed`);
        }
      } catch (error) {
        onLog(`verify:dev: individual taskkill for PID ${exact.processId} failed: ${error}`);
      }
    }
    await sleep(Math.min(100, remaining()));
  }
}
