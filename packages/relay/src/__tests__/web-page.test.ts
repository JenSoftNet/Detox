/** Without a token, the relay answers only requests addressed to a loopback name. */
import { mkdtempSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, expect, it } from 'vitest';
import WebSocket from 'ws';

import { createDetoxRelay, type DetoxRelay } from '../relay';

const tempDir = (name: string): string => mkdtempSync(path.join(tmpdir(), `dtx-${name}-`));

let relay: DetoxRelay;
beforeEach(async () => {
  relay = await createDetoxRelay({
    port: 0,
    nodes: [{ name: 'mac-2', url: 'ws://127.0.0.1:1' }],
    blobs: { root: tempDir('blobs') },
    logs: { root: tempDir('logs') },
  });
});
afterEach(() => relay.close());

/** `fetch` owns the `Host` header, so this one goes through `http.request`. */
function statusFor(host: string): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port: relay.port, path: '/v1/runs', headers: { Host: host } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    })
      .on('error', reject)
      .end();
  });
}

function dial(host: string): Promise<void> {
  const ws = new WebSocket(`ws://127.0.0.1:${String(relay.port)}`, { headers: { Host: host } });
  return new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  }).finally(() => ws.terminate());
}

it('refuses an HTTP request addressed to another name', async () => {
  const port = String(relay.port);
  expect(await statusFor(`example.com:${port}`)).toBe(403);
  expect(await statusFor(`localhost:${port}`)).toBe(200);
});

it('refuses a WebSocket addressed to another name', async () => {
  const port = String(relay.port);
  await expect(dial(`example.com:${port}`)).rejects.toThrow(/403/);
  await expect(dial(`localhost:${port}`)).resolves.toBeUndefined();
});
