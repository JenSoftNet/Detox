/**
 * The app's answer to `currentStatus` (DetoxSync's status report) in one
 * line: which sync resources keep the app busy.
 */

interface BusyResource {
  name?: unknown;
}

interface AppStatusReport {
  app_status?: unknown;
  busy_resources?: unknown;
}

/** The names of the busy resources, in the app's own order, without repeats. */
export function busyResources(status: unknown): string[] {
  const resources = (status as AppStatusReport | null | undefined)?.busy_resources;
  if (!Array.isArray(resources)) return [];
  const names = resources.map((resource: unknown) => (resource as BusyResource | null)?.name);
  return [...new Set(names.filter((name): name is string => typeof name === 'string'))];
}

/** `undefined` is a question the app left unanswered. */
export function describeAppStatus(status: unknown): string {
  if (status === undefined) return 'The app did not answer a status request';
  const busy = busyResources(status);
  if (busy.length > 0) return `The app is busy with: ${busy.join(', ')}`;
  return (status as AppStatusReport | null | undefined)?.app_status === 'idle' ? 'The app is idle' : 'The app is busy';
}
