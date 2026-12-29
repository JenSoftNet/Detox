/**
 * A node's log after the client leaves: a log that arrives shortly after is kept
 * whole, and a node that stops responding does not keep the session open.
 */
import { mkdtempSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer, type RawData } from 'ws';

import { PROTOCOL_VERSION, SERVER_INFO_METHOD } from '@detox-remote/protocol';

import { createDetoxRelay, type DetoxRelay } from '../relay';

const tempDir = (name: string): string => mkdtempSync(path.join(tmpdir(), `dtx-${name}-`));

interface Frame {
  id?: string;
}

interface RunRow {
  runId: string;
  endedAt?: string;
}

interface LogRow {
  node: { id: string };
  msg?: string;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** `ws` hands a text frame over as a Buffer. */
const frameOf = (data: RawData): Frame => JSON.parse((data as Buffer).toString('utf8')) as Frame;

const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

interface LogNode {
  url: string;
  /** Resolves once the node's log is being followed. */
  followed: Promise<ServerResponse>;
  /** Resolves once the node's command socket is closed. */
  left: Promise<void>;
}

/** Announces a log, answers one allocation, and leaves the log stream to the test. */
async function startNode(): Promise<LogNode> {
  let follow!: (res: ServerResponse) => void;
  const followed = new Promise<ServerResponse>((resolve) => (follow = resolve));
  let leave!: () => void;
  const left = new Promise<void>((resolve) => (leave = resolve));
  const http = createServer((_req, res) => {
    res.writeHead(200);
    res.flushHeaders();
    follow(res);
  });
  const wss = new WebSocketServer({ server: http });
  wss.on('connection', (ws) => {
    ws.send(
      JSON.stringify({
        jsonrpc: '2.0',
        method: SERVER_INFO_METHOD,
        params: { protocol: PROTOCOL_VERSION, server: 'fake', log: { runId: 'node-run' } },
      }),
    );
    ws.on('message', (data) => {
      const { id } = frameOf(data);
      ws.send(JSON.stringify({ jsonrpc: '2.0', id, result: { allocationId: 'a-1' } }));
    });
    ws.on('close', () => leave());
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  closers.push(() => {
    for (const client of wss.clients) client.terminate();
    http.closeAllConnections();
    http.close();
  });
  return { url: `ws://127.0.0.1:${String((http.address() as AddressInfo).port)}`, followed, left };
}

async function startRelay(url: string, logDrainMs?: number): Promise<DetoxRelay> {
  const relay = await createDetoxRelay({
    port: 0,
    nodes: [{ name: 'mac-2', url }],
    blobs: { root: tempDir('blobs') },
    logs: { root: tempDir('logs') },
    logDrainMs,
  });
  closers.push(() => relay.close());
  return relay;
}

/** Connects a client, allocates one device and leaves once `ready` resolves. */
async function visit(relay: DetoxRelay, ready: Promise<unknown>): Promise<void> {
  const client = new WebSocket(`ws://127.0.0.1:${String(relay.port)}`);
  closers.push(() => client.terminate());
  await new Promise((resolve, reject) => client.once('open', resolve).once('error', reject));
  const answered = new Promise<void>((resolve) => {
    client.on('message', (data) => {
      if (frameOf(data).id === '1') resolve();
    });
  });
  client.send(JSON.stringify({ jsonrpc: '2.0', id: '1', method: 'allocateDevice', params: {} }));
  await answered;
  await ready;
  client.close();
}

const get = (relay: DetoxRelay, route: string): Promise<Response> =>
  fetch(`http://127.0.0.1:${String(relay.port)}${route}`);

const runs = async (relay: DetoxRelay): Promise<RunRow[]> => (await (await get(relay, '/v1/runs')).json()) as RunRow[];

const ended = (relay: DetoxRelay): Promise<void> =>
  vi.waitFor(async () => expect((await runs(relay))[0].endedAt).toBeDefined(), { timeout: 5_000 });

it('keeps the whole of a log that arrives shortly after the client leaves', async () => {
  const node = await startNode();
  const relay = await startRelay(node.url);
  await visit(relay, node.followed);

  const res = await node.followed;
  await node.left;
  const names = ['first', 'second', 'last'];
  for (const [seq, name] of names.entries()) {
    await sleep(50);
    const line = { seq, ts: Date.now(), level: 'info', kind: 'log', node: { id: name, type: 'rpc', name }, msg: name };
    res.write(`${JSON.stringify(line)}\n`);
  }
  res.end();
  await ended(relay);

  const [{ runId }] = await runs(relay);
  const log = await (await get(relay, `/v1/runs/${runId}/log`)).text();
  const lines = log
    .trim()
    .split('\n')
    .map((text) => JSON.parse(text) as LogRow);
  expect(lines.filter((line) => line.node.id.startsWith('mac-2/')).map((line) => line.msg)).toEqual(names);
  expect(log).not.toContain('did not finish its log');
});

it('ends the session after the drain time', async () => {
  const node = await startNode();
  const relay = await startRelay(node.url, 300);
  await visit(relay, node.followed);

  expect((await runs(relay))[0].endedAt).toBeUndefined();
  await ended(relay);
});
