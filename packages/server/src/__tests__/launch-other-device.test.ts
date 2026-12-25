/** Two simulators, one listener port: a launch is answered only by the app it spawned. */
import { createServer, type AddressInfo } from 'node:net';

import { describe, it, expect, afterEach } from 'vitest';
import type {
  ConnectedAppsParams,
  ConnectedAppsResult,
  InvokeParams,
  InvokeResult,
  LaunchAppParams,
  LaunchAppResult,
} from '@detox-remote/protocol';
import type { DeviceInfo, SimulatorOps } from '@detox-remote/driver-ios';

import { DetoxServerImpl } from '../DetoxServerImpl';
import type { DetoxServerPeer } from '../DetoxServerPeer';
import { iosHost, type IosHost } from './_ios-harness';

type UndoFn = () => void | Promise<void>;
interface HandlerCtx {
  signal?: AbortSignal;
  onUndo?: (fn: UndoFn) => void;
}
type Handler<P, R> = (params: P, ctx: HandlerCtx) => Promise<R>;
interface AllocateResponse {
  allocationId: string;
}

function capturingPeer() {
  const handlers = new Map<string, Handler<never, unknown>>();
  const registrars: Record<string, string> = {
    onAllocateDevice: 'allocate',
    onLaunchApp: 'launchApp',
    onInvoke: 'invoke',
    onConnectedApps: 'connectedApps',
  };
  const peer = new Proxy(
    {},
    {
      get: (_target, prop: string) => {
        const key = registrars[prop];
        if (key) return (handler: Handler<never, unknown>) => handlers.set(key, handler);
        return () => {};
      },
    },
  ) as DetoxServerPeer;
  const call =
    <P, R>(key: string): Handler<P, R> =>
    async (params, ctx) => {
      const handler = handlers.get(key);
      if (!handler) throw new Error(`${key} handler was never registered`);
      const undo: UndoFn[] = [];
      try {
        return (await handler(params as never, { ...ctx, onUndo: (fn: UndoFn) => undo.push(fn) })) as R;
      } catch (err) {
        for (let i = undo.length - 1; i >= 0; i--) await Promise.resolve(undo[i]()).catch(() => undefined);
        throw err;
      }
    };
  return {
    peer,
    allocate: call<{ type: string }, AllocateResponse>('allocate'),
    launchApp: call<LaunchAppParams, LaunchAppResult>('launchApp'),
    invoke: call<InvokeParams, InvokeResult>('invoke'),
    connectedApps: call<ConnectedAppsParams, ConnectedAppsResult>('connectedApps'),
  };
}

interface InboundFrame {
  type: string;
  messageId?: number;
}

const REDIAL_MS = 30;
/** A fresh process needs longer to dial than a running one needs to redial. */
const COLD_START_MS = 200;

/** A native that answers the handshake, echoes invokes, and redials after any close while it lives. */
class FakeNative {
  readonly sockets: WebSocket[] = [];
  alive = true;
  invokes = 0;
  logins = 0;
  constructor(
    private readonly url: string,
    private readonly loginId: string,
  ) {}
  dial(): void {
    if (!this.alive) return;
    const ws = new WebSocket(this.url);
    this.sockets.push(ws);
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ type: 'login', messageId: 0, params: { sessionId: this.loginId, role: 'app' } }));
    });
    ws.addEventListener('message', (event) => {
      const frame = JSON.parse(String(event.data)) as InboundFrame;
      if (frame.type === 'loginSuccess') this.logins += 1;
      if (frame.type === 'isReady') ws.send(JSON.stringify({ type: 'ready', messageId: -1000 }));
      if (frame.type === 'invoke') {
        this.invokes += 1;
        ws.send(JSON.stringify({ type: 'invokeResult', messageId: frame.messageId, params: {} }));
      }
    });
    ws.addEventListener('close', () => {
      setTimeout(() => this.dial(), REDIAL_MS);
    });
    ws.addEventListener('error', () => undefined);
  }
  kill(): void {
    this.alive = false;
    for (const ws of this.sockets) ws.close();
  }
}

interface FakeLaunch {
  udid: string;
  bundleId: string;
  detox?: { serverUrl: string; sessionId: string };
}

const BUNDLE = 'com.example.app';
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A port that is free now, for two server lives to prefer in turn. */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

/** The port a device's app listener has. */
async function listenerPort(host: IosHost, udid: string): Promise<string> {
  return new URL((await host.driver.device(udid)).apps.url.replace(/^ws/, 'http')).port;
}

/** One server life over one simulator. Its launches start a {@link FakeNative} after `startDelayMs`. */
function serverLife(udid: string, preferredPort: number, natives: FakeNative[], startDelayMs = 0) {
  const devices = [{ name: 'iPhone 17', udid, state: 'Shutdown', os: { platform: 'iOS', name: 'iOS 26.5' } } as DeviceInfo];
  const simulatorOps = {
    list: async () => devices,
    boot: async () => true,
    shutdown: async () => true,
    resolveFrameworkPath: async () => '/fake/Detox.framework/Detox',
    launch: async ({ detox }: FakeLaunch) => {
      const native = new FakeNative(detox?.serverUrl ?? '', detox?.sessionId ?? '');
      natives.push(native);
      setTimeout(() => native.dial(), startDelayMs);
      return 4242 + natives.length;
    },
    terminate: async () => undefined,
  } as unknown as SimulatorOps;
  const host = iosHost(simulatorOps, { preferredPort });
  const door = capturingPeer();
  new DetoxServerImpl({ serverPeer: door.peer, driverHost: host.host });
  return { host, ...door };
}

const hosts: IosHost[] = [];
const natives: FakeNative[] = [];
afterEach(async () => {
  for (const native of natives.splice(0)) native.kill();
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
});

describe('a launch drives the app it spawned on its own simulator', () => {
  it('answers a launch with the app of its own simulator while an app of another simulator redials the port', async () => {
    const port = await freePort();

    // The first life: the port goes to simulator A, and the app launched there dials it.
    const first = serverLife('udid-A', port, natives);
    const a = await first.allocate({ type: 'ios.simulator' }, {});
    await first.launchApp({ allocationId: a.allocationId, appId: BUNDLE }, {});
    const [other] = natives;
    expect(other?.logins).toBe(1);
    // Simulator A's app redials the port.
    await first.host.close();

    // The second life: the same port goes to simulator B.
    const second = serverLife('udid-B', port, natives, COLD_START_MS);
    hosts.push(second.host);
    const b = await second.allocate({ type: 'ios.simulator' }, {});
    expect(await listenerPort(second.host, 'udid-B')).toBe(String(port));
    await sleep(REDIAL_MS * 4);
    expect((await second.connectedApps({ allocationId: b.allocationId }, {})).apps).toEqual([]);

    const launched = await second.launchApp({ allocationId: b.allocationId, appId: BUNDLE }, {});
    await second.invoke(
      { allocationId: b.allocationId, appHandleId: launched.appHandleId, invocation: { type: 'action', action: 'tap' } },
      {},
    );
    expect(natives[1]?.invokes).toBe(1);
    expect(other?.invokes).toBe(0);
    expect(other?.logins).toBe(1);
  });

  it('gives the launch to its own app when an app on the bare address uses the same session id', async () => {
    const port = await freePort();
    const life = serverLife('udid-B', port, natives, COLD_START_MS);
    hosts.push(life.host);
    const b = await life.allocate({ type: 'ios.simulator' }, {});
    expect(await listenerPort(life.host, 'udid-B')).toBe(String(port));

    // An app launched outside the server dials the bare address.
    const outside = new FakeNative(`ws://127.0.0.1:${String(port)}`, BUNDLE);
    natives.push(outside);
    outside.dial();
    await sleep(REDIAL_MS * 4);
    // With no launch waiting it is attachable.
    expect((await life.connectedApps({ allocationId: b.allocationId }, {})).apps).toHaveLength(1);

    const launched = await life.launchApp({ allocationId: b.allocationId, appId: BUNDLE }, {});
    await life.invoke(
      { allocationId: b.allocationId, appHandleId: launched.appHandleId, invocation: { type: 'action', action: 'tap' } },
      {},
    );
    expect(natives[1]?.invokes).toBe(1);
    expect(outside.invokes).toBe(0);
  });
});
