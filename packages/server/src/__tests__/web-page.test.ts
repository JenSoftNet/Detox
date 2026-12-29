/** The server refuses requests from web pages. */
import { mkdtempSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import WebSocket from 'ws';

import { createDetoxRemoteServer, type DetoxRemoteServer } from '../server';

const PAGE = { Origin: 'http://example.com' };
const tempDir = (name: string): string => mkdtempSync(path.join(tmpdir(), `dtx-${name}-`));

let server: DetoxRemoteServer;
beforeEach(async () => {
  server = await createDetoxRemoteServer({
    port: 0,
    maxPool: 1,
    blobs: { root: tempDir('blobs') },
    logs: { root: tempDir('logs') },
  });
});
afterEach(() => server.close());

function dial(headers: Record<string, string>): Promise<void> {
  const ws = new WebSocket(`ws://127.0.0.1:${String(server.port)}`, { headers });
  return new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  }).finally(() => ws.terminate());
}

it('refuses the WebSocket of a page and accepts a Detox client', async () => {
  await expect(dial(PAGE)).rejects.toThrow(/403/);
  await expect(dial({})).resolves.toBeUndefined();
});

it('refuses the HTTP request of a page', async () => {
  const url = `http://127.0.0.1:${String(server.port)}/v1/runs`;
  expect((await fetch(url, { headers: PAGE })).status).toBe(403);
  expect((await fetch(url)).status).toBe(200);
});

/** `fetch` owns the `Host` header, so this one goes through `http.request`. */
function statusFor(host: string): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port: server.port, path: '/v1/runs', headers: { Host: host } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    })
      .on('error', reject)
      .end();
  });
}

it('without a token, answers only requests addressed to a loopback name', async () => {
  const port = String(server.port);
  for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]) {
    expect(await statusFor(host)).toBe(200);
  }
  for (const host of [`example.com:${port}`, `127.0.0.1.example.com:${port}`]) {
    expect(await statusFor(host)).toBe(403);
  }
  await expect(dial({ Host: `example.com:${port}` })).rejects.toThrow(/403/);
});

it('logs the refused Host and the setting that admits it', async () => {
  const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  try {
    await expect(dial({ Host: 'host.docker.internal:8080' })).rejects.toThrow(/403/);
    const logged = write.mock.calls.map(([chunk]) => String(chunk)).join('');
    expect(logged).toContain('"host.docker.internal:8080"');
    expect(logged).toContain('DETOX_SERVER_TOKEN');
    expect(logged).not.toContain('web page');
  } finally {
    write.mockRestore();
  }
});
