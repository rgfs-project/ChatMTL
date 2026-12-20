#!/usr/bin/env node
/**
 * Direct dev:server smoke test (phase-01 follow-up).
 *
 * Reads the package script, accepts only a simple direct `node ...` command,
 * and spawns process.execPath with the saved arguments and shell:false. This
 * deliberately avoids npm/cmd wrappers. It checks direct startup and HTTP
 * serving only; it does NOT prove concurrently, proxy, or watch-reload behavior.
 *
 * Cleanup is limited to the positively identified spawned tree:
 * - POSIX: detached process group, SIGTERM deadline, then SIGKILL escalation.
 * - Windows: before any recording or tree kill, validate the root's parent PID,
 *   executable, full normalized argv, and creation time against this spawn.
 *   First-capture absence/reuse/ambiguity adopts nothing and permits no kills.
 *   Later captures revalidate the established root. Once it exits, the
 *   descendant set is frozen; only previously verified exact identities may be
 *   individually terminated after fresh checks. Replacement roots and new or
 *   reused descendants are never adopted. Snapshots remain non-atomic. Port
 *   checks never select kills, and DATA_DIR is preserved on uncertainty.
 */
import { Buffer } from 'node:buffer';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  cleanupWindowsProcessTree,
  createSpawnExpectation,
  createWindowsProcessTracker,
  windowsTicksFromUnixMs,
} from './windows-process-identity.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const START_TIMEOUT_MS = 20_000;
const CLEANUP_TIMEOUT_MS = 15_000;
const ROOT_CREATION_WINDOW_SKEW_MS = 1_000;
const POLL_MS = 50;

class VerifyError extends Error {}

function fail(message) {
  throw new VerifyError(message);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(predicate, timeoutMs, message) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await sleep(POLL_MS);
  }
  fail(message);
}

export function parseDevServerArguments(pkg) {
  const command = pkg.scripts?.['dev:server'];
  if (typeof command !== 'string') {
    fail('package.json scripts.dev:server must be a string');
  }
  const match = /^node ([^\s]+(?: [^\s]+)*)$/.exec(command);
  if (match === null) {
    fail(`dev:server must use the simple direct "node ..." form; received: ${command}`);
  }
  const args = match[1].split(' ');
  const safeArgument = /^[A-Za-z0-9_./:\\,@%+=:-]+$/;
  if (args.some((arg) => !safeArgument.test(arg))) {
    fail(`dev:server contains unsupported shell syntax or quoting: ${command}`);
  }

  let entry;
  if (args.length === 4 && args[0] === '--watch' && args[1] === '--import' && args[2] === 'tsx') {
    entry = args[3];
  } else if (args.length === 3 && args[0] === '--watch' && args[1] === '--import=tsx') {
    entry = args[2];
  } else {
    fail(`dev:server must use only --watch with --import tsx and one entry: ${command}`);
  }

  const segments = entry.split(/[\\/]/);
  if (
    !/\.(?:[cm]?js|ts|tsx)$/.test(entry) ||
    entry.startsWith('/') ||
    entry.startsWith('\\') ||
    /^[A-Za-z]:/.test(entry) ||
    segments.includes('..')
  ) {
    fail(`dev:server entry must be a safe relative script path: ${entry}`);
  }
  return args;
}

function captureOutput(child) {
  const logs = [];
  const state = { exitInfo: null, spawnError: null, stderr: '' };
  let stdoutBuffer = '';

  child.stdout.on('data', (chunk) => {
    stdoutBuffer += chunk.toString('utf8');
    let newlineIndex;
    while ((newlineIndex = stdoutBuffer.indexOf('\n')) >= 0) {
      const line = stdoutBuffer.slice(0, newlineIndex);
      stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
      if (line.trim() === '') continue;
      try {
        logs.push(JSON.parse(line));
      } catch {
        logs.push({ raw: line });
      }
    }
  });
  child.stderr.on('data', (chunk) => {
    state.stderr += chunk.toString('utf8');
  });
  child.on('error', (error) => {
    state.spawnError = error;
  });
  child.on('exit', (code, signal) => {
    state.exitInfo = { code, signal };
  });

  return {
    logs,
    state,
    describe: () =>
      `logs=${JSON.stringify(logs)} stderr=${JSON.stringify(state.stderr)} ` +
      `exit=${JSON.stringify(state.exitInfo)} spawnError=${String(state.spawnError)}`,
  };
}

export const WINDOWS_PROCESS_QUERY = `
$rows = @(Get-CimInstance Win32_Process | Select-Object @{n='processId';e={$_.ProcessId}},@{n='parentProcessId';e={$_.ParentProcessId}},@{n='name';e={$_.Name}},@{n='commandLine';e={$_.CommandLine}},@{n='creationTicks';e={$_.CreationDate.ToUniversalTime().Ticks.ToString()}})
ConvertTo-Json -InputObject $rows -Compress
`;
const WINDOWS_PROCESS_ENCODED = Buffer.from(WINDOWS_PROCESS_QUERY, 'utf16le').toString('base64');

function readWindowsProcesses(timeoutMs = 10_000) {
  const result = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', WINDOWS_PROCESS_ENCODED],
    {
      shell: false,
      encoding: 'utf8',
      timeout: Math.max(1, timeoutMs),
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    },
  );
  if (result.error) {
    fail(`Windows process capture could not start: ${result.error.message}`);
  }
  if (result.status !== 0) {
    fail(`Windows process capture failed: ${result.stderr || result.stdout}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(result.stdout || '[]');
  } catch {
    fail(`Windows process capture returned invalid JSON: ${result.stdout.slice(0, 2_000)}`);
  }
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  return rows.map((row) => {
    if (
      !Number.isInteger(row?.processId) ||
      !Number.isInteger(row?.parentProcessId) ||
      typeof row?.name !== 'string' ||
      (typeof row?.commandLine !== 'string' && row?.commandLine !== null) ||
      typeof row?.creationTicks !== 'string' ||
      !/^\d+$/.test(row.creationTicks)
    ) {
      fail(`Windows process capture returned an invalid record: ${JSON.stringify(row)}`);
    }
    return {
      processId: row.processId,
      parentProcessId: row.parentProcessId,
      name: row.name,
      commandLine: row.commandLine,
      creationTicks: row.creationTicks,
    };
  });
}

function preflightWindows() {
  readWindowsProcesses();
  const result = spawnSync('taskkill.exe', ['/?'], {
    shell: false,
    encoding: 'utf8',
    timeout: 5_000,
    windowsHide: true,
  });
  if (result.error) {
    fail(`taskkill preflight could not start: ${result.error.message}`);
  }
  if (result.status !== 0) {
    fail(`taskkill preflight failed with status ${result.status}`);
  }
}

function runTaskkill(pid, tree, timeoutMs = 10_000) {
  const args = ['/PID', String(pid), '/F'];
  if (tree) args.push('/T');
  return spawnSync('taskkill.exe', args, {
    shell: false,
    encoding: 'utf8',
    timeout: Math.max(1, timeoutMs),
    windowsHide: true,
  });
}

function processGroupExists(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    return true;
  }
}

async function cleanupPosix(child) {
  const pgid = child.pid;
  if (pgid === undefined) return;

  try {
    process.kill(-pgid, 'SIGTERM');
  } catch (error) {
    if (error?.code !== 'ESRCH') throw error;
  }

  const termDeadline = Date.now() + 5_000;
  while (processGroupExists(pgid) && Date.now() < termDeadline) {
    await sleep(POLL_MS);
  }
  if (!processGroupExists(pgid)) {
    console.log('verify:dev: POSIX process group exited after SIGTERM');
    return;
  }

  try {
    process.kill(-pgid, 'SIGKILL');
  } catch (error) {
    if (error?.code !== 'ESRCH') throw error;
  }
  await waitUntil(
    () => !processGroupExists(pgid),
    5_000,
    `POSIX process group ${pgid} survived SIGKILL escalation`,
  );
  console.log('verify:dev: POSIX process group required SIGKILL escalation and is gone');
}

async function isPortOpen(port) {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new VerifyError(`port ${port} check timed out`));
    }, 1_000);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(true);
    });
    socket.once('error', (error) => {
      clearTimeout(timer);
      if (error?.code === 'ECONNREFUSED') {
        resolve(false);
      } else {
        reject(error);
      }
    });
  });
}

async function assertPortClosed(port) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (!(await isPortOpen(port))) {
      console.log(`verify:dev: port ${port} is closed; no port-owner kill was attempted`);
      return;
    }
    await sleep(100);
  }
  fail(
    `port ${port} still accepts connections after recorded-tree cleanup; ` +
      'the owner was not identified and was not killed',
  );
}

function assertSingleListeningGeneration(output, dataDir) {
  const generations = output.logs.filter(
    (entry) =>
      entry.msg === 'listening' &&
      entry.dataDir === dataDir &&
      Number.isInteger(entry.port) &&
      entry.port > 0 &&
      entry.port <= 65_535,
  );
  if (generations.length > 1) {
    fail(
      `dev:server emitted ${generations.length} listening generations; ` +
        'watch reload is outside this smoke test’s scope',
    );
  }
  return generations[0] ?? null;
}

async function assertHealth(port, expectedVersion, describeState) {
  let response;
  try {
    response = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    fail(`dev:server health request failed: ${String(error)} ${describeState()}`);
  }
  if (response.status !== 200) {
    fail(`dev:server health returned HTTP ${response.status} ${describeState()}`);
  }

  let body;
  try {
    body = await response.json();
  } catch {
    fail(`dev:server health returned malformed JSON ${describeState()}`);
  }
  const validShape =
    typeof body === 'object' &&
    body !== null &&
    !Array.isArray(body) &&
    Object.keys(body).sort().join(',') === 'status,version' &&
    body.status === 'ok' &&
    typeof body.version === 'string';
  if (!validShape || body.version !== expectedVersion) {
    fail(
      `dev:server health returned an invalid DTO ${JSON.stringify(body)}; ` +
        `expected exactly { status: "ok", version: ${JSON.stringify(expectedVersion)} }`,
    );
  }
}

async function main() {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const args = parseDevServerArguments(pkg);
  if (process.platform === 'win32') {
    // Fail before spawning if identity capture or taskkill is unavailable.
    preflightWindows();
  }

  const dataDir = mkdtempSync(join(tmpdir(), 'chatds-verify-dev-'));
  const notBeforeTicks = windowsTicksFromUnixMs(Date.now() - ROOT_CREATION_WINDOW_SKEW_MS);
  const child = spawn(process.execPath, args, {
    cwd: root,
    env: {
      ...process.env,
      PORT: '0',
      DATA_DIR: dataDir,
      NODE_ENV: 'development',
      LOG_LEVEL: 'info',
    },
    shell: false,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const notAfterTicks = windowsTicksFromUnixMs(Date.now() + ROOT_CREATION_WINDOW_SKEW_MS);
  if (child.pid === undefined) {
    rmSync(dataDir, { recursive: true, force: true });
    fail('dev:server child did not receive a PID');
  }

  const output = captureOutput(child);
  let tracker = null;
  let port = null;
  let failure = null;
  let cleanupVerified = false;

  try {
    if (process.platform === 'win32') {
      tracker = createWindowsProcessTracker({
        expectation: createSpawnExpectation({
          rootPid: child.pid,
          parentPid: process.pid,
          execPath: process.execPath,
          args,
          notBeforeTicks,
          notAfterTicks,
        }),
        readProcesses: readWindowsProcesses,
      });
    }
    tracker?.capture();
    await waitUntil(
      () => {
        if (output.state.spawnError !== null) {
          fail(`dev:server could not start: ${output.state.spawnError} ${output.describe()}`);
        }
        if (output.state.exitInfo !== null) {
          fail(`dev:server exited before listening ${output.describe()}`);
        }
        const listening = assertSingleListeningGeneration(output, dataDir);
        if (listening !== null) {
          port = listening.port;
          return true;
        }
        return false;
      },
      START_TIMEOUT_MS,
      `dev:server did not report listening within 20s ${output.describe()}`,
    );

    // Revalidate the established root before recording current descendants.
    tracker?.capture();
    console.log(`verify:dev: direct dev:server listening on ephemeral port ${port}`);
    await assertHealth(port, pkg.version, output.describe);
    assertSingleListeningGeneration(output, dataDir);
    console.log('verify:dev: ok — direct startup and exact health DTO/version');
  } catch (error) {
    failure = error;
  }

  try {
    if (process.platform === 'win32') {
      if (tracker === null) {
        fail('Windows spawn identity could not be established; no process kill was attempted');
      }
      await cleanupWindowsProcessTree({
        tracker,
        kill: runTaskkill,
        timeoutMs: CLEANUP_TIMEOUT_MS,
        onLog: console.log,
      });
    } else {
      await cleanupPosix(child);
    }
    if (port !== null) {
      await assertPortClosed(port);
    }
    cleanupVerified = true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    failure = new VerifyError(
      `${failure === null ? '' : `${failure.message}; `}cleanup failed: ${message} ${output.describe()}`,
    );
  } finally {
    if (cleanupVerified) {
      try {
        rmSync(dataDir, { recursive: true, force: true });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        failure = new VerifyError(
          `${failure === null ? '' : `${failure.message}; `}temporary DATA_DIR cleanup failed: ${message}`,
        );
      }
    } else {
      const preservation = `temporary DATA_DIR preserved at ${dataDir} because cleanup was not verified`;
      console.error(`verify:dev: ${preservation}`);
      failure = new VerifyError(`${failure === null ? '' : `${failure.message}; `}${preservation}`);
    }
  }

  if (failure !== null) throw failure;
  console.log(
    'verify:dev: PASS — scope is direct startup/HTTP only; ' +
      'concurrently, proxy interaction, and watch reload are not asserted',
  );
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
    console.error(`\nverify:dev: FAIL — ${message}`);
    process.exit(1);
  });
}
