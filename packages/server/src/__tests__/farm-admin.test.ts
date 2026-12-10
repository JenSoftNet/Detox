import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';

import { createDetoxRemoteServer, DEFAULT_HOST } from '../server';
import type { SimulatorOps } from '@detox-remote/driver-ios';

const simulatorOps = { list: async () => [] } as unknown as SimulatorOps;
const TOKEN = '0123456789abcdef';
const auth = { authorization: `Bearer ${TOKEN}` };

describe('farm admin surface', () => {
  it('is guarded by the server token', async () => {
    const { server } = await startFarm();
    try {
      expect((await fetch(url(server.port, 'status'))).status).toBe(401);
      const status: unknown = await (await fetch(url(server.port, 'status'), { headers: auth })).json();
      expect(status).toEqual({ kind: 'detox-farm', version: 'v1', activeSessions: 0, draining: false });
    } finally {
      await server.close();
    }
  });

  it('refuses a drain to a tarball that was never uploaded', async () => {
    const { server } = await startFarm();
    try {
      const res = await drain(server.port, 'a'.repeat(64));
      expect(res.status).toBe(409);
    } finally {
      await server.close();
    }
  });

  it('drains: records next, refuses new sessions, closes after the last one ends', async () => {
    const { server, nextFile } = await startFarm();
    const body = Buffer.from('tarball bytes');
    const hex = createHash('sha256').update(body).digest('hex');
    const put = await fetch(`http://${DEFAULT_HOST}:${String(server.port)}/v1/blobs/sha256/${hex}`, {
      method: 'PUT',
      headers: { ...auth, 'content-length': String(body.length) },
      body,
    });
    expect(put.status).toBe(201);

    const ws = new WebSocket(`ws://${DEFAULT_HOST}:${String(server.port)}`, { headers: auth });
    await new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject));

    const res = await drain(server.port, hex);
    expect(res.status).toBe(202);
    expect(readFileSync(nextFile, 'utf8').trim()).toBe(hex);

    const refused = new WebSocket(`ws://${DEFAULT_HOST}:${String(server.port)}`, { headers: auth });
    const code = await new Promise((resolve) => refused.once('unexpected-response', (_req, r) => resolve(r.statusCode)));
    expect(code).toBe(503);

    ws.close();
    // The last session ending closes the server on its own: the port stops answering.
    await vi.waitFor(() => expect(fetch(url(server.port, 'status'), { headers: auth })).rejects.toThrow(), {
      timeout: 5_000,
    });
    await expect(server.close()).resolves.toBeUndefined();
  });
});

async function startFarm() {
  const dir = mkdtempSync(path.join(tmpdir(), 'detox-farm-admin-'));
  const nextFile = path.join(dir, 'next');
  const server = await createDetoxRemoteServer({
    port: 0,
    maxPool: 4,
    simulatorOps,
    auth: { type: 'static-token', token: TOKEN },
    blobs: { root: path.join(dir, 'blobs') },
    logs: { root: path.join(dir, 'logs') },
    farm: { version: 'v1', nextFile },
  });
  return { server, nextFile };
}

function url(port: number, action: string): string {
  return `http://${DEFAULT_HOST}:${String(port)}/v1/farm/${action}`;
}

function drain(port: number, next: string): Promise<Response> {
  return fetch(url(port, 'drain'), { method: 'POST', headers: auth, body: JSON.stringify({ next }) });
}
