import { Writable } from 'node:stream';
import * as readline from 'node:readline';
import { pathToFileURL } from 'node:url';

import { UserRegistry } from '../server/src/auth/user-registry';
import { loadConfig, loadDotEnvFile, resolveLocalUserId } from '../server/src/config';
import { AppError } from '../server/src/errors/app-error';
import { createLogger } from '../server/src/logger';
import { DataPaths } from '../server/src/storage/paths';

interface CliOptions {
  username: string;
  admin: boolean;
  adoptLocalData: boolean;
  help: boolean;
}

const USAGE =
  'Usage: npm run user:create -- --username <name> [--admin] [--adopt-local-data]\n' +
  'The password is read from an interactive prompt or stdin, never argv.';

export function parseUserCreateArgs(args: readonly string[]): CliOptions {
  let username: string | null = null;
  let admin = false;
  let adoptLocalData = false;
  let help = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--username') {
      if (username !== null) throw AppError.validation('Duplicate --username flag');
      const value = args[index + 1];
      if (value === undefined || value.startsWith('--')) {
        throw AppError.validation('--username requires a value');
      }
      username = value;
      index += 1;
    } else if (argument === '--admin') {
      if (admin) throw AppError.validation('Duplicate --admin flag');
      admin = true;
    } else if (argument === '--adopt-local-data') {
      if (adoptLocalData) throw AppError.validation('Duplicate --adopt-local-data flag');
      adoptLocalData = true;
    } else if (argument === '--help' || argument === '-h') {
      help = true;
    } else {
      throw AppError.validation('Unknown or forbidden argument');
    }
  }
  if (!help && username === null) throw AppError.validation('--username is required');
  return { username: username ?? '', admin, adoptLocalData, help };
}

/** Mask TTY echo; piped stdin uses its first line and emits no prompt. */
export async function readPasswordFromStdin(): Promise<string> {
  if (!process.stdin.isTTY) {
    const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    const iterator = lines[Symbol.asyncIterator]();
    const next = await iterator.next();
    lines.close();
    return next.done === true ? '' : String(next.value);
  }

  let muted = false;
  const output = new Writable({
    write(chunk, _encoding, callback) {
      if (!muted) process.stdout.write(chunk);
      callback();
    },
  });
  const prompt = readline.createInterface({
    input: process.stdin,
    output,
    terminal: true,
  });
  return new Promise<string>((resolve, reject) => {
    prompt.once('SIGINT', () => {
      prompt.close();
      reject(new Error('Password entry cancelled'));
    });
    prompt.question('Password: ', (answer) => {
      muted = false;
      process.stdout.write('\n');
      prompt.close();
      resolve(answer);
    });
    muted = true;
  });
}

export async function main(args: readonly string[] = process.argv.slice(2)): Promise<void> {
  const options = parseUserCreateArgs(args);
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  loadDotEnvFile();
  const config = loadConfig();
  const password = await readPasswordFromStdin();
  const registry = new UserRegistry({
    paths: new DataPaths(config.DATA_DIR),
    logger: createLogger({ level: config.LOG_LEVEL }),
  });
  const user = await registry.createUser({
    username: options.username,
    password,
    role: options.admin ? 'admin' : 'user',
    ...(options.adoptLocalData
      ? { id: resolveLocalUserId(config), adoptExistingDirectory: true }
      : {}),
  });
  // Explicit DTO only: never print the canonical record or password digest.
  process.stdout.write(`${JSON.stringify({ user })}\n`);
}

const invoked =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) {
  void main().catch((error: unknown) => {
    const message =
      error instanceof AppError
        ? error.message
        : error instanceof Error && error.name === 'ConfigError'
          ? error.message
          : 'User creation failed';
    process.stderr.write(`${message}\n${USAGE}\n`);
    process.exitCode = 1;
  });
}
