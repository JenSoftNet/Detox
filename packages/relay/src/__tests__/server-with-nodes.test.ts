/** `detox server` with `server.nodes`, over real sockets: one address, this Mac's devices and another server's. */
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';

import { Peer, createWebSocketChannel } from '@detox-remote/core';
import { createDetoxRemoteServer, generateToken, type DetoxRemoteServer, type ServerDeps } from '@detox-remote/server';

import type { RelayNodeConfig } from '../nodes';
import { createServerWithNodes, type ServerWithNodesDeps } from '../server-with-nodes';

const PUBLIC_TOKEN = generateToken();
const OTHER_TOKEN = generateToken();
const LOOPBACK = '127.0.0.1';

interface AllocateResult {
  allocationId: string;
  device: { udid: string };
}

const running: DetoxRemoteServer[] = [];
const clients: WebSocket[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) client.terminate();
  for (const server of running.splice(0).reverse()) await server.close();
});

const tempDir = (name: string): string => mkdtempSync(path.join(tmpdir(), `dtx-${name}-`));

/** A fake `simctl` with one booted simulator. */
function oneSimulator(udid: string): ServerDeps['simulatorOps'] {
  return {
    list: async () => [{ name: 'iPhone 17', udid, state: 'Booted', os: { platform: 'iOS' } }],
    boot: async () => false,
    shutdown: async () => true,
    state: async () => 'Booted',
  } as unknown as ServerDeps['simulatorOps'];
}

function depsFor(udid: string, token: string): ServerDeps {
  return {
    port: 0,
    maxPool: 1,
    auth: { type: 'static-token', token },
    simulatorOps: oneSimulator(udid),
    blobs: { root: tempDir('blobs') },
    logs: { root: tempDir('logs') },
  };
}

async function startOther(): Promise<RelayNodeConfig> {
  const server = await createDetoxRemoteServer(depsFor('other-sim', OTHER_TOKEN));
  running.push(server);
  return { name: 'mac-2', url: `ws://${LOOPBACK}:${String(server.port)}`, token: OTHER_TOKEN };
}

async function start(
  nodes: RelayNodeConfig[],
  overrides: Partial<ServerWithNodesDeps> = {},
): Promise<DetoxRemoteServer> {
  const server = await createServerWithNodes({ ...depsFor('local-sim', PUBLIC_TOKEN), nodes, ...overrides });
  running.push(server);
  return server;
}

async function connect(port: number, token = PUBLIC_TOKEN): Promise<Peer> {
  const ws = new WebSocket(`ws://${LOOPBACK}:${String(port)}`, { headers: { Authorization: `Bearer ${token}` } });
  clients.push(ws);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  return Peer.create(createWebSocketChannel(ws));
}

const allocate = (peer: Peer): Promise<AllocateResult> =>
  peer.request({ method: 'allocateDevice', params: { type: 'ios.simulator' } });

describe('createServerWithNodes', () => {
  it('hands out this Mac first, then the other server, and refuses when both are full', async () => {
    const server = await start([await startOther()]);
    const peer = await connect(server.port);

    expect((await allocate(peer)).device.udid).toBe('local-sim');
    expect((await allocate(peer)).device.udid).toBe('other-sim');
    await expect(allocate(peer)).rejects.toMatchObject({ code: 2001 });
  });

  it('takes the devices back when the client leaves', async () => {
    const server = await start([await startOther()]);
    await allocate(await connect(server.port));
    clients[0].close();

    const next = await connect(server.port);
    await vi.waitFor(async () => {
      expect((await allocate(next)).device.udid).toBe('local-sim');
    }, 5_000);
  });

  it('serves this Mac while the other server is down', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const server = await start([{ name: 'mac-2', url: `ws://${LOOPBACK}:1` }]);

    expect((await allocate(await connect(server.port))).device.udid).toBe('local-sim');
    await vi.waitFor(() => expect(errors.mock.calls.flat().join('\n')).toContain('could not connect to node "mac-2"'));
    errors.mockRestore();
  });

  it('checks the public token', async () => {
    const server = await start([await startOther()]);
    expect(server.host).toBe(LOOPBACK);
    await expect(connect(server.port, OTHER_TOKEN)).rejects.toThrow(/401/);
  });

  it('stores an uploaded app once', async () => {
    const root = tempDir('shared-blobs');
    const server = await start([await startOther()], { blobs: { root } });
    const body = Buffer.from('an app archive');
    const hex = createHash('sha256').update(body).digest('hex');
    const url = `http://${LOOPBACK}:${String(server.port)}/v1/blobs/sha256/${hex}`;
    const headers = { authorization: `Bearer ${PUBLIC_TOKEN}` };
    expect((await fetch(url, { method: 'PUT', headers, body })).status).toBe(201);

    const peer = await connect(server.port);
    const { allocationId } = await allocate(peer);
    // The bytes are no archive: the local server read them from the shared store and refused them there.
    const refusal: unknown = await peer
      .request({ method: 'installApp', params: { allocationId, blob: { algo: 'sha256', hex } } })
      .catch((err: unknown) => err);
    expect(String(refusal)).not.toMatch(/could not stage|re-upload/);
    expect(refusal).toBeInstanceOf(Error);
    expect(readdirSync(path.join(root, 'sha256'))).toEqual([hex]);
  });

  it('answers "all busy" when two full servers list each other', async () => {
    // The first server needs the second one's port before it exists.
    const probe = await createDetoxRemoteServer(depsFor('x', OTHER_TOKEN));
    const { port } = probe;
    await probe.close();
    const first = await start([{ name: 'second', url: `ws://${LOOPBACK}:${String(port)}`, token: PUBLIC_TOKEN }]);
    await start([{ name: 'first', url: `ws://${LOOPBACK}:${String(first.port)}`, token: PUBLIC_TOKEN }], {
      port,
      simulatorOps: oneSimulator('second-sim'),
    });

    const peer = await connect(first.port);
    expect((await allocate(peer)).device.udid).toBe('local-sim');
    expect((await allocate(peer)).device.udid).toBe('second-sim');
    await expect(allocate(peer)).rejects.toMatchObject({ code: 2001 });
  });

  it('with maxPool 0 hands out only the devices of the other servers', async () => {
    const door = await start([await startOther()], { maxPool: 0 });
    expect((await allocate(await connect(door.port))).device.udid).toBe('other-sim');

    // Asked by another server, it has nothing to offer: that is final, not "busy".
    const front = await start([{ name: 'door', url: `ws://${LOOPBACK}:${String(door.port)}`, token: PUBLIC_TOKEN }], {
      maxPool: 0,
    });
    await expect(allocate(await connect(front.port))).rejects.toMatchObject({ code: 2002 });
  });

  it('refuses a web page, with a valid token too', async () => {
    const server = await start([await startOther()]);
    const headers = { Authorization: `Bearer ${PUBLIC_TOKEN}`, Origin: 'http://example.com' };
    const ws = new WebSocket(`ws://${LOOPBACK}:${String(server.port)}`, { headers });
    clients.push(ws);
    await expect(
      new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      }),
    ).rejects.toThrow(/403/);
    const page = await fetch(`http://${LOOPBACK}:${String(server.port)}/v1/runs`, { headers });
    expect(page.status).toBe(403);
  });

  it('refuses a list that names this server', async () => {
    const free = await createDetoxRemoteServer(depsFor('x', OTHER_TOKEN));
    const { port } = free;
    await free.close();
    const self = { name: 'mac-1', url: `ws://${LOOPBACK}:${String(port)}` };
    await expect(start([self], { port })).rejects.toThrow(/"mac-1".*this server's own address/);
  });

  it('refuses the reserved name', async () => {
    const node = { name: 'local', url: `ws://${LOOPBACK}:1` };
    await expect(start([node])).rejects.toThrow(/"local" is taken/);
  });
});
