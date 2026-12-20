#!/usr/bin/env node
/**
 * Full verification (phase-01).
 *
 * Builds the project, starts the REAL server on an ephemeral port with a
 * temporary DATA_DIR, then checks:
 *   1. GET /api/health -> 200 with exactly { status: "ok", version }
 *      (version must match package.json)
 *   2. GET on an unknown route -> canonical 404 error contract
 *   3. SIGTERM -> clean shutdown with exit code 0
 *
 * Exits non-zero on the first failed check. No test hooks exist in the
 * server; this script exercises the production entry point as-is.
 *
 * Note on Windows: Node cannot deliver POSIX signals to child processes, so
 * the graceful-shutdown assertion (exit code 0 after SIGTERM) is enforced on
 * POSIX and in CI (ubuntu). On Windows the script still asserts the process
 * terminates and reports the platform limitation explicitly.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';

class VerifyError extends Error {}

function fail(message) {
  throw new VerifyError(message);
}

async function main() {
  // 1. Build ---------------------------------------------------------------
  console.log('verify: running npm run build ...');
  const build = spawnSync(npmCommand, ['run', 'build'], {
    cwd: root,
    stdio: 'inherit',
    // Node refuses to spawn .cmd shims without a shell on Windows.
    shell: process.platform === 'win32',
  });
  if (build.error) {
    fail(`build could not start: ${build.error.message}`);
  }
  if (build.status !== 0) {
    fail(`npm run build exited with code ${build.status}`);
  }

  // 2. Temporary DATA_DIR ----------------------------------------------------
  const dataDir = mkdtempSync(join(tmpdir(), 'chatds-verify-'));

  // 3. Start the real server on an ephemeral port ---------------------------
  const child = spawn(process.execPath, ['dist/server/index.js'], {
    cwd: root,
    env: {
      ...process.env,
      PORT: '0',
      DATA_DIR: dataDir,
      NODE_ENV: 'production',
      LOG_LEVEL: 'info',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const serverLogs = [];
  let stdoutBuffer = '';
  let stderrBuffer = '';
  child.stdout.on('data', (chunk) => {
    stdoutBuffer += chunk.toString('utf8');
    let newlineIndex;
    while ((newlineIndex = stdoutBuffer.indexOf('\n')) >= 0) {
      const line = stdoutBuffer.slice(0, newlineIndex);
      stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
      if (line.trim() === '') continue;
      try {
        serverLogs.push(JSON.parse(line));
      } catch {
        serverLogs.push({ raw: line });
      }
    }
  });
  child.stderr.on('data', (chunk) => {
    stderrBuffer += chunk.toString('utf8');
  });

  let exitInfo = null;
  const exited = new Promise((resolve) => {
    child.on('exit', (code, signal) => {
      exitInfo = { code, signal };
      resolve({ code, signal });
    });
  });

  const describeServerState = () =>
    `logs=${JSON.stringify(serverLogs)} stderr=${JSON.stringify(stderrBuffer)}`;

  // Always clean up: kill the child if still alive, remove the temp DATA_DIR.
  // (fail() throws, so this finally runs on every failure path too.)
  try {
    const port = await (async () => {
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline) {
        if (exitInfo !== null) {
          fail(
            `server exited before listening (code=${exitInfo.code}, signal=${exitInfo.signal}) ${describeServerState()}`,
          );
        }
        const listening = serverLogs.find(
          (entry) => entry.msg === 'listening' && typeof entry.port === 'number',
        );
        if (listening) {
          return listening.port;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      fail(`server did not report listening within 20s ${describeServerState()}`);
    })();

    const base = `http://127.0.0.1:${port}`;
    console.log(`verify: server listening on ephemeral port ${port}`);

    // 4. Health endpoint -----------------------------------------------------
    const healthResponse = await fetch(`${base}/api/health`);
    if (healthResponse.status !== 200) {
      fail(`GET /api/health returned status ${healthResponse.status}`);
    }
    const healthBody = await healthResponse.json();
    const healthKeys = Object.keys(healthBody).sort();
    if (
      healthKeys.join(',') !== 'status,version' ||
      healthBody.status !== 'ok' ||
      typeof healthBody.version !== 'string'
    ) {
      fail(`GET /api/health returned unexpected body ${JSON.stringify(healthBody)}`);
    }
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    if (healthBody.version !== pkg.version) {
      fail(`health version ${healthBody.version} does not match package.json ${pkg.version}`);
    }
    console.log('verify: ok — GET /api/health -> 200 with canonical shape');

    // 5. Unknown route -> canonical 404 --------------------------------------
    const notFoundResponse = await fetch(`${base}/api/definitely-not-a-route`);
    const notFoundBody = await notFoundResponse.json();
    if (notFoundResponse.status !== 404) {
      fail(`unknown route returned status ${notFoundResponse.status}, expected 404`);
    }
    if (
      typeof notFoundBody?.error?.code !== 'string' ||
      notFoundBody.error.code !== 'NOT_FOUND' ||
      typeof notFoundBody.error.message !== 'string' ||
      Object.keys(notFoundBody).join(',') !== 'error'
    ) {
      fail(`unknown route returned non-canonical body ${JSON.stringify(notFoundBody)}`);
    }
    console.log('verify: ok — unknown route -> canonical 404');

    // 6. Clean shutdown --------------------------------------------------------
    child.kill('SIGTERM');
    const exit = await Promise.race([
      exited,
      new Promise((resolve) => setTimeout(() => resolve(null), 10000)),
    ]);
    if (exit === null) {
      fail('server did not exit within 10s of SIGTERM');
    }
    const shutdownLogged = serverLogs.some((entry) => entry.msg === 'shutting down');
    if (exit.code === 0 && shutdownLogged) {
      console.log('verify: ok — clean shutdown on SIGTERM (exit code 0)');
    } else if (process.platform === 'win32' && exit.signal === 'SIGTERM') {
      console.log(
        'verify: note — Windows cannot deliver SIGTERM to child processes; ' +
          'the graceful-shutdown assertion (exit code 0) is enforced on POSIX and in CI',
      );
    } else {
      fail(
        `server shutdown was not clean (code=${exit.code}, signal=${exit.signal}, shutdownLogged=${shutdownLogged}) ${describeServerState()}`,
      );
    }
  } finally {
    if (exitInfo === null) {
      child.kill('SIGKILL');
    }
    rmSync(dataDir, { recursive: true, force: true });
  }

  console.log('\nverify: PASS');
}

main().catch((error) => {
  const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
  console.error(`\nverify: FAIL — ${message}`);
  process.exit(1);
});
