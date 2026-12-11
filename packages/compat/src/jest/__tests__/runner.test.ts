import { describe, expect, it, vi } from 'vitest';

import { retriesFromEnv, retryRunner } from '../runner';

type Listener = (payload: unknown[]) => unknown;

interface Script {
  /** Per round: what each test path does. */
  rounds: Array<Record<string, 'pass' | 'fail' | 'crash' | 'empty'>>;
  seenIndexes: string[];
  interruptAfterRound?: number;
}

interface State {
  round: number;
}

const watcherOf = (script: Script, state: State) => ({
  isInterrupted: () => script.interruptAfterRound !== undefined && state.round > script.interruptAfterRound,
});

/** A stand-in for jest-runner's TestRunner: plays a script, one entry per `runTests` call. */
function fakeRunner(script: Script, state: State) {
  return class {
    readonly listeners = new Map<string, Listener>();

    on(event: string, listener: Listener) {
      this.listeners.set(event, listener);
      return () => this.listeners.delete(event);
    }

    async runTests(tests: Array<{ path: string }>) {
      const plan = script.rounds[state.round++];
      script.seenIndexes.push(String(process.env.DETOX_RERUN_INDEX));
      for (const test of tests) {
        const outcome = plan[test.path];
        await this.listeners.get('test-file-start')?.([test]);
        await this.listeners.get('test-case-start')?.([test.path, { name: 'case' }]);
        await this.listeners.get('test-case-result')?.([test.path, { status: outcome }]);
        if (outcome === 'crash') {
          await this.listeners.get('test-file-failure')?.([test, { message: `crash ${String(state.round)}` }]);
        } else {
          await this.listeners.get('test-file-success')?.([
            test,
            { numFailingTests: outcome === 'fail' ? 1 : 0, testResults: outcome === 'empty' ? [] : [{}], attempt: state.round },
          ]);
        }
      }
    }
  };
}

async function run(script: Script, retries: number, paths: string[]) {
  const state = { round: 0 };
  const Runner = retryRunner(fakeRunner(script, state), retries);
  const runner = new Runner({ rootDir: '/project' }, {});
  const events: string[] = [];
  for (const event of ['test-file-start', 'test-case-start', 'test-case-result', 'test-file-success', 'test-file-failure']) {
    runner.on(event, (payload) => {
      const [first, second] = payload as [{ path?: string } | string, { attempt?: number; message?: string } | undefined];
      const file = typeof first === 'string' ? first : String(first.path);
      events.push(`${event} ${file}${second?.attempt === undefined ? '' : ` #${String(second.attempt)}`}${second?.message === undefined ? '' : ` ${second.message}`}`);
    });
  }
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    await runner.runTests(paths.map((path) => ({ path })), watcherOf(script, state), {});
    return { events, said: stderr.mock.calls.map(([text]) => String(text)), rounds: state.round, runner };
  } finally {
    stderr.mockRestore();
    delete process.env.DETOX_RERUN_INDEX;
  }
}

describe('the retry runner', () => {
  it('reports a file once, by its last attempt, and runs only the failed files again', async () => {
    const script: Script = {
      rounds: [{ '/project/a.test.js': 'fail', '/project/b.test.js': 'pass' }, { '/project/a.test.js': 'pass' }],
      seenIndexes: [],
    };
    const { events, said, rounds } = await run(script, 2, ['/project/a.test.js', '/project/b.test.js']);

    expect(rounds).toBe(2);
    expect(script.seenIndexes).toEqual(['0', '1']);
    expect(events).toEqual([
      'test-file-start /project/a.test.js',
      'test-file-start /project/b.test.js',
      'test-case-start /project/b.test.js',
      'test-case-result /project/b.test.js',
      'test-file-success /project/b.test.js #1',
      'test-case-start /project/a.test.js',
      'test-case-result /project/a.test.js',
      'test-file-success /project/a.test.js #2',
    ]);
    expect(said).toEqual(['detox: retrying failed files, attempt 2 of 3: a.test.js\n']);
  });

  it('gives up after 1+N attempts and reports the last one: failing tests, a crash, a file with no tests', async () => {
    const paths = ['/project/fail.test.js', '/project/crash.test.js', '/project/empty.test.js'];
    const plan = { '/project/fail.test.js': 'fail', '/project/crash.test.js': 'crash', '/project/empty.test.js': 'empty' } as const;
    const script: Script = { rounds: [plan, plan], seenIndexes: [] };
    const { events, rounds } = await run(script, 1, paths);

    expect(rounds).toBe(2);
    expect(events.filter((event) => event.startsWith('test-file-s') || event.startsWith('test-file-f'))).toEqual([
      'test-file-start /project/fail.test.js',
      'test-file-start /project/crash.test.js',
      'test-file-start /project/empty.test.js',
      'test-file-success /project/fail.test.js #2',
      'test-file-failure /project/crash.test.js crash 2',
      'test-file-success /project/empty.test.js #2',
    ]);
    // The last round streams its test cases as they come.
    expect(events.filter((event) => event.startsWith('test-case'))).toHaveLength(6);
  });

  it('starts no further round once the run is interrupted, and reports what it has', async () => {
    const script: Script = { rounds: [{ '/project/a.test.js': 'fail' }], seenIndexes: [], interruptAfterRound: 0 };
    const { events, rounds } = await run(script, 3, ['/project/a.test.js']);
    expect(rounds).toBe(1);
    expect(events.at(-1)).toBe('test-file-success /project/a.test.js #1');
  });

  it('drops a listener on request', async () => {
    const script: Script = { rounds: [{ '/project/a.test.js': 'pass' }], seenIndexes: [] };
    const state = { round: 0 };
    const Runner = retryRunner(fakeRunner(script, state), 1);
    const runner = new Runner({ rootDir: '/project' }, {});
    const heard = vi.fn();
    runner.on('test-file-start', heard)();
    await runner.runTests([{ path: '/project/a.test.js' }], watcherOf(script, state), {});
    expect(heard).not.toHaveBeenCalled();
    delete process.env.DETOX_RERUN_INDEX;
  });

  it('reads DETOX_RETRIES as a whole non-negative number', () => {
    expect(retriesFromEnv(undefined)).toBe(0);
    expect(retriesFromEnv('3')).toBe(3);
    for (const value of ['-1', '1.5', 'many']) {
      expect(() => retriesFromEnv(value)).toThrow(`DETOX_RETRIES must be a non-negative integer, got "${value}"`);
    }
  });
});
