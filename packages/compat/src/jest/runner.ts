/**
 * `detox/runners/jest/runner` — jest's `runner` with file-level retries.
 * `DETOX_RETRIES=N` (set by `detox test --retries N`) gives every test file
 * up to 1+N attempts: the files that failed run again in a later round of
 * the same jest run. Unset or 0, this module is the project's own
 * jest-runner, untouched.
 *
 * Jest counts only what the runner emits, so an attempt reaches the
 * reporters, `--bail` and the exit code only when it is the file's last one.
 * Each round sets `DETOX_RERUN_INDEX` (0, 1, …); jest forks its workers per
 * round, so test files read the index of their own attempt.
 */
import path from 'node:path';

import { requireFromProject } from './project-modules';

type Listener = (payload: unknown[]) => unknown;
type Unsubscribe = () => void;

interface TestFile {
  path: string;
}

interface FileResult {
  numFailingTests: number;
  testExecError?: unknown;
  leaks?: unknown;
  testResults: unknown[];
}

interface Watcher {
  isInterrupted(): boolean;
}

interface RunnerGlobalConfig {
  rootDir: string;
}

/** The slice of jest-runner's `TestRunner` this module drives. */
interface InnerRunner {
  on(event: string, listener: Listener): Unsubscribe;
  runTests(tests: TestFile[], watcher: Watcher, options: unknown): Promise<void>;
}

/** Jest's own constructor arguments: the global config, the context, and (jest 30) the runner options. */
type RunnerArgs = [globalConfig: RunnerGlobalConfig, context: unknown, options?: unknown];

type RunnerClass = new (...args: RunnerArgs) => InnerRunner;

interface JestRunnerModule {
  default: RunnerClass;
}

const TestRunner = requireFromProject<JestRunnerModule>(
  'jest-runner',
  'it ships with jest; add jest-runner to your devDependencies when your package manager does not expose it',
).default;

/** `DETOX_RETRIES` as a number of extra attempts; anything but a whole non-negative number refuses. */
export function retriesFromEnv(value: string | undefined): number {
  const retries = Number(value ?? 0);
  if (!Number.isInteger(retries) || retries < 0) {
    throw new Error(`DETOX_RETRIES must be a non-negative integer, got "${String(value)}"`);
  }
  return retries;
}

/** Jest's own rule for a failed file: a `test-file-success` arrives for those too. */
function isFailedFile(result: FileResult): boolean {
  return result.numFailingTests > 0 || Boolean(result.testExecError) || Boolean(result.leaks) || result.testResults.length === 0;
}

export function retryRunner(Inner: RunnerClass, retries: number): RunnerClass {
  return class DetoxRetryRunner implements InnerRunner {
    readonly isSerial?: boolean;
    readonly supportsEventEmitters = true;
    readonly #inner: InnerRunner;
    readonly #rootDir: string;
    readonly #listeners = new Map<string, Set<Listener>>();

    constructor(...args: RunnerArgs) {
      this.#inner = new Inner(...args);
      this.#rootDir = args[0].rootDir;
    }

    on(event: string, listener: Listener): Unsubscribe {
      const set = this.#listeners.get(event) ?? new Set<Listener>();
      this.#listeners.set(event, set.add(listener));
      return () => set.delete(listener);
    }

    async #emit(event: string, payload: unknown[]): Promise<void> {
      for (const listener of this.#listeners.get(event) ?? []) await listener(payload);
    }

    async runTests(tests: TestFile[], watcher: Watcher, options: unknown): Promise<void> {
      /** Test path → the test-case events of its current attempt. */
      const held = new Map<string, Array<[string, unknown[]]>>();
      let round = 0;
      let failed: TestFile[] = [];

      const onCase = (event: string): Listener => (payload) => {
        if (round === retries) return this.#emit(event, payload);
        const filePath = payload[0] as string;
        held.set(filePath, [...(held.get(filePath) ?? []), [event, payload]]);
        return undefined;
      };
      const settle = async (test: TestFile, isFailure: boolean, event: string, payload: unknown[]): Promise<void> => {
        const cases = held.get(test.path) ?? [];
        held.delete(test.path);
        if (isFailure && round < retries && !watcher.isInterrupted()) {
          failed.push(test);
          return;
        }
        for (const [caseEvent, casePayload] of cases) await this.#emit(caseEvent, casePayload);
        await this.#emit(event, payload);
      };

      const subscriptions = [
        this.#inner.on('test-file-start', (payload) => (round === 0 ? this.#emit('test-file-start', payload) : undefined)),
        this.#inner.on('test-case-start', onCase('test-case-start')),
        this.#inner.on('test-case-result', onCase('test-case-result')),
        this.#inner.on('test-file-success', (payload) =>
          settle(payload[0] as TestFile, isFailedFile(payload[1] as FileResult), 'test-file-success', payload),
        ),
        this.#inner.on('test-file-failure', (payload) => settle(payload[0] as TestFile, true, 'test-file-failure', payload)),
      ];

      try {
        for (let pending = tests; pending.length > 0 && !watcher.isInterrupted(); round++) {
          if (round > 0) {
            const files = pending.map((test) => path.relative(this.#rootDir, test.path)).join(', ');
            process.stderr.write(`detox: retrying failed files, attempt ${String(round + 1)} of ${String(retries + 1)}: ${files}\n`);
          }
          process.env.DETOX_RERUN_INDEX = String(round);
          failed = [];
          await this.#inner.runTests(pending, watcher, options);
          pending = failed;
        }
      } finally {
        for (const unsubscribe of subscriptions) unsubscribe();
      }
    }
  };
}

const retries = retriesFromEnv(process.env.DETOX_RETRIES);

export default retries > 0 ? retryRunner(TestRunner, retries) : TestRunner;
