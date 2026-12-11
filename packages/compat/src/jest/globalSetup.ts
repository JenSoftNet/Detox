/**
 * `detox/runners/jest/globalSetup` (spec 010's runner contract): v21 has
 * nothing to start before workers exist. The CLI resolved the config once
 * (spec 009's snapshot); the server is not started from here; each worker's
 * first environment setup opens its own session.
 *
 * One check runs here, before any test: retries that were asked for need
 * `detox/runners/jest/runner` as the project's `runner`, and a run that
 * would not retry refuses to start.
 */

/** The slice of jest's project config this module reads. */
interface ProjectConfig {
  runner?: unknown;
}

const RETRY_RUNNER = /[\\/]runners[\\/]jest[\\/]runner(\.js)?$/;

export function assertRetryRunner(retries: string | undefined, projectConfig: ProjectConfig | undefined): void {
  if (!(Number(retries) > 0) || projectConfig === undefined) return;
  const runner = projectConfig.runner;
  if (typeof runner === 'string' && RETRY_RUNNER.test(runner)) return;
  throw new Error(
    `detox test --retries ${String(retries)} needs \`runner: 'detox/runners/jest/runner'\` in your jest config — ` +
      `the configured runner is ${JSON.stringify(runner)}, which runs every file once`,
  );
}

export default function globalSetup(_globalConfig?: unknown, projectConfig?: ProjectConfig): Promise<void> {
  return Promise.resolve().then(() => assertRetryRunner(process.env.DETOX_RETRIES, projectConfig));
}
