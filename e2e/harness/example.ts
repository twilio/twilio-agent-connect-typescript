/**
 * Run an example (a file under `getting_started/examples`) as the agent under test.
 *
 * The example runs unchanged, as `npm run example -- <file>` runs it (tsx with
 * `getting_started/examples/tsconfig.json`), in its own process, reading
 * `getting_started/examples/.env` itself. Its output is kept and printed when it
 * fails to start, and can be read with `output()`.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { connect } from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { REPO_ROOT } from '../env';

const EXAMPLES_TSCONFIG = 'getting_started/examples/tsconfig.json';

/** Whether something accepts connections on `port`, over IPv4 or IPv6. */
function listening(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = connect({ host: 'localhost', port, timeout: 1000 });
    const done = (result: boolean): void => {
      socket.destroy();
      resolve(result);
    };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.once('timeout', () => done(false));
  });
}

/** One example, given by its path from the repo root, listening on `port` (TACServer's 8000). */
export class ExampleServer {
  readonly path: string;
  private process: ChildProcess | undefined;
  private exitCode: number | null | undefined;
  private log = '';

  constructor(
    readonly example: string,
    readonly port: number
  ) {
    this.path = path.join(REPO_ROOT, example);
  }

  private currentExitCode(): number | null | undefined {
    return this.exitCode;
  }

  /** The example's stdout and stderr so far. */
  output(): string {
    return this.log;
  }

  async start(timeoutMs = 30_000): Promise<void> {
    if (!existsSync(this.path)) {
      throw new Error(`Example not found: ${this.path}`);
    }
    if (await listening(this.port)) {
      throw new Error(`Port ${this.port} is already in use; stop whatever holds it.`);
    }
    // One process, not tsx's CLI (which runs the example in a child of its own):
    // `node --import tsx` with the same tsconfig. It stays in the run's process
    // group, so Ctrl+C on the run ends it too, and stop() can kill it outright.
    const child = spawn(process.execPath, ['--import', 'tsx', this.example], {
      cwd: REPO_ROOT,
      env: { ...process.env, TSX_TSCONFIG_PATH: EXAMPLES_TSCONFIG },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.process = child;
    this.exitCode = undefined;
    // If the run exits without stop() (an uncaught error), don't leave it on the port.
    const killOnExit = (): void => {
      child.kill('SIGKILL');
    };
    process.once('exit', killOnExit);
    child.stdout?.on('data', (chunk: Buffer) => (this.log += chunk.toString()));
    child.stderr?.on('data', (chunk: Buffer) => (this.log += chunk.toString()));
    child.once('exit', code => {
      this.exitCode = code;
      process.off('exit', killOnExit);
    });

    const name = path.basename(this.path);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      // Read through a function: TypeScript can't see the exit listener set it.
      const exitCode = this.currentExitCode();
      if (exitCode !== undefined) {
        throw new Error(
          `${name} exited with code ${String(exitCode)} before serving. Its output:\n${this.log}`
        );
      }
      if (await listening(this.port)) {
        return;
      }
      await sleep(200);
    }
    await this.stop();
    throw new Error(
      `${name} did not listen on port ${this.port} in ${timeoutMs / 1000}s. Its output:\n${this.log}`
    );
  }

  async stop(): Promise<void> {
    const child = this.process;
    this.process = undefined;
    if (!child?.pid || this.exitCode !== undefined) {
      return;
    }
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
    child.kill('SIGTERM');
    const timedOut = await Promise.race([exited.then(() => false), sleep(10_000).then(() => true)]);
    if (timedOut) {
      child.kill('SIGKILL');
      await exited;
    }
  }
}
