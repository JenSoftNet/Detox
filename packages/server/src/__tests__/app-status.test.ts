import { describe, expect, it } from 'vitest';

import { busyResources, describeAppStatus } from '../app-status';

describe('the app status line', () => {
  it('names the busy resources once each, in the app\'s order', () => {
    const status = { app_status: 'busy', busy_resources: [{ name: 'ui' }, { name: 'timers' }, { name: 'ui' }, { description: {} }, null, 7] };
    expect(busyResources(status)).toEqual(['ui', 'timers']);
    expect(describeAppStatus(status)).toBe('The app is busy with: ui, timers');
  });

  it('says idle, busy without a named resource, and unanswered apart', () => {
    expect(describeAppStatus({ app_status: 'idle' })).toBe('The app is idle');
    expect(describeAppStatus({ app_status: 'busy', busy_resources: [] })).toBe('The app is busy');
    expect(describeAppStatus(null)).toBe('The app is busy');
    expect(describeAppStatus(undefined)).toBe('The app did not answer a status request');
    expect(busyResources(undefined)).toEqual([]);
  });
});
