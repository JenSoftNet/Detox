import { afterEach, describe, expect, it } from 'vitest';

import globalSetup, { assertRetryRunner } from '../globalSetup';

describe('globalSetup', () => {
  afterEach(() => {
    delete process.env.DETOX_RETRIES;
  });

  it('refuses retries that the configured runner would not perform', async () => {
    process.env.DETOX_RETRIES = '3';
    await expect(globalSetup({}, { runner: '/project/node_modules/jest-runner/build/index.js' })).rejects.toThrow(
      "detox test --retries 3 needs `runner: 'detox/runners/jest/runner'` in your jest config",
    );
    expect(() => assertRetryRunner('1', {})).toThrow('the configured runner is undefined');
  });

  it('starts with the retry runner, without retries, and when jest hands it no project config', async () => {
    process.env.DETOX_RETRIES = '3';
    await expect(globalSetup({}, { runner: '/project/node_modules/detox/runners/jest/runner.js' })).resolves.toBeUndefined();
    await expect(globalSetup()).resolves.toBeUndefined();
    expect(() => assertRetryRunner('2', { runner: 'C:\\app\\node_modules\\detox\\runners\\jest\\runner' })).not.toThrow();
    expect(() => assertRetryRunner('0', { runner: 'jest-runner' })).not.toThrow();
    expect(() => assertRetryRunner(undefined, { runner: 'jest-runner' })).not.toThrow();
  });
});
