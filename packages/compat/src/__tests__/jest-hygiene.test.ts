/**
 * AbortSignal hygiene, wire half (spec 010's integration-gated contract):
 * driven through the real jest environment adopting a real compat session
 * over the fake transport, so what is asserted is the frame the v21 server
 * would actually see — a pending compat call at unit failure settles via a
 * real `$/cancelRequest` (the server-side handler's ctx.signal aborts; the
 * fake transport carries genuine Peer frames, so that abort has exactly one
 * possible source), never by socket death. Plus the composition rules:
 * an explicit per-call signal and the ambient scope each abort the call.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DetoxError, DetoxErrorCode } from 'detox/client';

import { by, cleanup, device, element, init, type CompatConfig } from '../index';
import { compatStateBox } from '../state';
import { DetoxCircusEnvironment } from '../jest/environment';
import globalTeardown from '../jest/globalTeardown';
import {
  FakeWebSocket,
  connectFakeServer,
  type FakeServer,
} from '../../../../detox/src/client/__tests__/helpers/fake-transport';

vi.mock('ws', async () => {
  const { FakeWebSocket: FakeWebSocketCtor } = await import(
    '../../../../detox/src/client/__tests__/helpers/fake-transport'
  );
  return { default: FakeWebSocketCtor };
});

const allocation = {
  allocationId: 'alloc-1',
  device: { udid: 'udid-1' },
  name: 'iPhone 17',
  os: 'iOS 26.5',
  state: 'booted',
  apps: { serverUrl: 'ws://127.0.0.1:8099' },
};

const box = compatStateBox();

async function initCompat(overrides: Partial<CompatConfig> = {}): Promise<FakeServer> {
  const initPromise = init({
    server: { url: 'ws://fake' },
    apps: [{ name: 'app', bundleId: 'com.example.app' }],
    ...overrides,
  });
  const server = connectFakeServer();
  server.onRequest('allocateDevice', async () => allocation);
  await initPromise;
  return server;
}

function writeSnapshotFixture(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'detox-jest-hygiene-'));
  const file = path.join(dir, 'config-snapshot.json');
  writeFileSync(
    file,
    JSON.stringify({
      configurationName: 'ios.sim',
      client: { server: 'ws://fake' },
      apps: [{ name: 'app', bundleId: 'com.example.app' }],
      device: { type: 'ios.simulator', query: {} },
    }),
  );
  return file;
}

function makeEnvironment(): DetoxCircusEnvironment {
  return new DetoxCircusEnvironment(
    {
      globalConfig: {} as never,
      projectConfig: { testEnvironmentOptions: {} } as never,
    },
    { console, docblockPragmas: {}, testPath: '/tmp/hygiene.test.js' },
  );
}

const dispatch = (env: DetoxCircusEnvironment, name: string): void => {
  (env.handleTestEvent as (event: unknown, state: unknown) => void)(
    { name },
    { currentDescribeBlock: { children: [{}] } },
  );
};

/**
 * Parks a request server-side until a `$/cancelRequest` aborts its ctx —
 * then unwinds like a real handler does (threads `ctx.signal`, rejects), so
 * the responder can answer `-32800` and the requester settles. A handler
 * that ignores its signal would park the caller forever — the caller
 * settles on the responder's word.
 */
interface ParkedRequest {
  sawCancel: Promise<void>;
}

interface CtxWithSignal {
  signal: AbortSignal;
}

function parkRequest(server: FakeServer, method: string): ParkedRequest {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  server.onRequest(method, (_params, ctx) => {
    const signal = (ctx as CtxWithSignal).signal;
    return new Promise((_never, reject) => {
      signal.addEventListener(
        'abort',
        () => {
          resolve();
          reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
        },
        { once: true },
      );
    });
  });
  return { sawCancel: promise };
}

const savedEnv = process.env.DETOX_CONFIG_SNAPSHOT_PATH;

beforeEach(() => {
  FakeWebSocket.created.length = 0;
  process.env.DETOX_CONFIG_SNAPSHOT_PATH = writeSnapshotFixture();
});

afterEach(async () => {
  if (savedEnv === undefined) delete process.env.DETOX_CONFIG_SNAPSHOT_PATH;
  else process.env.DETOX_CONFIG_SNAPSHOT_PATH = savedEnv;
  box.ambient = undefined;
  box.unrefSocket = false;
  await cleanup();
});

describe('unit failure cancels the stray call through the real machinery', () => {
  it('a pending call at test failure settles ABORTED via $/cancelRequest, not socket death', async () => {
    const server = await initCompat();
    const env = makeEnvironment();
    await env.setup(); // adopts the live session — box.state is set
    try {
      const { sawCancel } = parkRequest(server, 'sendToHome');
      dispatch(env, 'test_fn_start');
      const stray = device.sendToHome();
      dispatch(env, 'test_fn_failure');
      await expect(stray).rejects.toMatchObject({ name: 'AbortError' });
      // The server-side handler's ctx aborted: on this transport the only
      // path there is a $/cancelRequest frame — the socket never closed
      // (the next assertion proves the session is still alive).
      await sawCancel;
      dispatch(env, 'test_fn_start');
      server.onRequest('setLocation', async () => null);
      await expect(device.setLocation(1, 2)).resolves.toBeUndefined();
    } finally {
      await env.teardown();
    }
  });

  it('a failed test reports what its cancelled call was waiting for, on the error jest prints (spec 020)', async () => {
    const server = await initCompat();
    const env = makeEnvironment();
    await env.setup();
    try {
      server.onRequest('sendToHome', (_params, ctx) => {
        const { signal, waiting } = ctx as CtxWithSignal & { waiting: (on: string) => void };
        waiting('backgrounding');
        return new Promise((_never, reject) => signal.addEventListener('abort', () => reject(new Error('stopped'))));
      });
      const test = { errors: [] as unknown[] };
      (env.handleTestEvent as (event: unknown, state: unknown) => void)({ name: 'test_fn_start', test }, {});
      const stray = device.sendToHome();
      stray.catch(() => undefined);
      const verdict = 'Exceeded timeout of 500 ms for a test.';
      test.errors.push([verdict, undefined]);
      await (env.handleTestEvent as (event: unknown, state: unknown) => Promise<void>)(
        { name: 'test_fn_failure', test, error: verdict },
        {},
      );
      expect(test.errors).toEqual([[expect.stringMatching(/^Exceeded timeout of 500 ms for a test\.\n\nInterrupted: sendToHome — backgrounding for \d+ms$/), undefined]]);
    } finally {
      await env.teardown();
    }
  });

  it('a PASSING unit aborts nothing; environment teardown aborts the file scope', async () => {
    const server = await initCompat();
    const env = makeEnvironment();
    await env.setup();
    const { sawCancel } = parkRequest(server, 'sendToHome');
    dispatch(env, 'test_fn_start');
    const leftover = device.sendToHome();
    leftover.catch(() => undefined);
    dispatch(env, 'test_done');
    // The passing test's leftover is not touched at the unit boundary…
    let settled = false;
    leftover.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    // …and dies with the file, unconditionally.
    await env.teardown();
    await expect(leftover).rejects.toMatchObject({ name: 'AbortError' });
    await sawCancel;
  });
});

describe('the worker-exit obligations', () => {
  it('init under the environment UNREFS the socket — an idle session cannot hold a worker open', async () => {
    // The environment sets box.unrefSocket before init; the client must then
    // actually unref the underlying net socket at connect. The fake carries
    // a spy where ws keeps its net.Socket.
    box.unrefSocket = true;
    const unref = vi.fn();
    const initPromise = init({
      server: { url: 'ws://fake' },
      apps: [{ name: 'app', bundleId: 'com.example.app' }],
    });
    const socket = FakeWebSocket.created.at(-1) as FakeWebSocket & {
      _socket?: { unref: () => void };
    };
    socket._socket = { unref };
    const server = connectFakeServer();
    server.onRequest('allocateDevice', async () => allocation);
    await initPromise;
    expect(unref).toHaveBeenCalledTimes(1);
  });

  it('a refused allocation (pool exhausted) fails the FILE through env.setup, typed and retryable', async () => {
    // Through the environment: setup runs the init itself; the refusal must
    // surface as the file's failure with the code name stamped, and leave
    // the box empty so the next file's setup retries on its own terms.
    const env = makeEnvironment();
    const setupPromise = env.setup();
    setupPromise.catch(() => undefined);
    // env.setup → super.setup → loadSnapshot → compat.init constructs the
    // socket; poll for it rather than assume the microtask count.
    for (let i = 0; i < 200 && FakeWebSocket.created.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const server = connectFakeServer();
    server.onRequest('allocateDevice', async () => {
      // The frozen 002/004 refusal, thrown server-side so it travels the wire.
      throw new DetoxError('Every simulator matching the query is busy', {
        code: DetoxErrorCode.DETOX_POOL_EXHAUSTED,
      });
    });
    await expect(setupPromise).rejects.toMatchObject({
      code: DetoxErrorCode.DETOX_POOL_EXHAUSTED,
      message: expect.stringContaining('DETOX_POOL_EXHAUSTED') as unknown as string,
    });
    expect(box.state).toBeUndefined();
    expect(box.pendingInit).toBeUndefined();
    await env.teardown();
  });
});

describe('scope ↔ explicit-signal composition (either aborts the call)', () => {
  it('an explicit per-call signal still aborts under a live ambient scope', async () => {
    const server = await initCompat();
    const env = makeEnvironment();
    await env.setup();
    try {
      parkRequest(server, 'sendToHome');
      dispatch(env, 'test_fn_start');
      const explicit = new AbortController();
      const call = device.sendToHome(explicit.signal);
      explicit.abort(new Error('caller changed its mind'));
      await expect(call).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      await env.teardown();
    }
  });

  it('the ambient scope aborts a call that carried its own (unfired) signal', async () => {
    const server = await initCompat();
    const env = makeEnvironment();
    await env.setup();
    try {
      const { sawCancel } = parkRequest(server, 'sendToHome');
      dispatch(env, 'test_fn_start');
      const explicit = new AbortController();
      const call = device.sendToHome(explicit.signal);
      dispatch(env, 'test_fn_failure');
      await expect(call).rejects.toMatchObject({ name: 'AbortError' });
      await sawCancel;
    } finally {
      await env.teardown();
    }
  });
});

describe('one surface object per name (spec 021)', () => {
  it('a later copy is handed the first copy\'s object, and the surface is registered under its names', async () => {
    const { sharedSurface } = await import('../state');
    const compat = await import('../index');
    expect(sharedSurface('device', { another: 'copy' })).toBe(compat.device);
    expect(sharedSurface('element', () => undefined)).toBe(compat.element);
    expect(Object.keys(box.surface).sort()).toEqual(['by', 'device', 'element', 'expect', 'waitFor']);
  });
});

interface FileGlobals {
  device: typeof device;
  element: typeof element;
  detox: { device: typeof device };
}

describe('one device per test file, one session per worker', () => {
  it('a launchApp wrapper one file puts on the global device does not reach the next file', async () => {
    const server = await initCompat();
    server.onRequest('setLocation', async () => null);
    const { sharedSurface } = await import('../state');
    const globalsOf = (env: DetoxCircusEnvironment): FileGlobals => env.global as unknown as FileGlobals;
    const launched: string[] = [];
    const wrap = (file: string, target: typeof device): void => {
      const orig = target.launchApp.bind(target);
      target.launchApp = async (...args) => {
        launched.push(file);
        return orig(...args);
      };
    };

    const first = makeEnvironment();
    await first.setup();
    const firstDevice = globalsOf(first).device;
    try {
      wrap('first', firstDevice);
      expect(sharedSurface('device', {})).toBe(firstDevice);
      expect(globalsOf(first).detox.device).toBe(firstDevice);
      await expect(firstDevice.setLocation(1, 2)).resolves.toBeUndefined();
      const fileElement = globalsOf(first).element;
      expect(fileElement(by.id('x'))).toEqual(element(by.id('x')));
    } finally {
      await first.teardown();
    }

    const launchApp = vi.spyOn(device, 'launchApp').mockResolvedValue(undefined);
    const second = makeEnvironment();
    await second.setup();
    const secondDevice = globalsOf(second).device;
    try {
      expect(secondDevice).not.toBe(firstDevice);
      expect(Object.hasOwn(secondDevice, 'launchApp')).toBe(false);
      expect(sharedSurface('device', {})).toBe(secondDevice);
      wrap('second', secondDevice);
      await secondDevice.launchApp();
      expect(launched).toEqual(['second']);
      expect(launchApp).toHaveBeenCalledTimes(1);
      await expect(secondDevice.setLocation(3, 4)).resolves.toBeUndefined();
    } finally {
      launchApp.mockRestore();
      await second.teardown();
    }
    expect(sharedSurface('device', {})).toBe(device);
  });
});

/** An `env.setup()` that has dialled; `done` is its outcome. Boxed, so awaiting the dial does not await the outcome. */
interface DialedSetup {
  done: Promise<void>;
}

/** What one fake server was asked, for a session of its own device. */
interface ServedDevice {
  located: string[];
  steps: string[];
}

interface LogFrame {
  phase: string;
  name?: string;
}

interface DeviceParams {
  allocationId: string;
}

describe('a connection that closes under a session', () => {
  /** Runs `env.setup()` up to its dial; the caller answers or refuses the new socket. */
  async function setupUntilDial(env: DetoxCircusEnvironment): Promise<DialedSetup> {
    const dialed = FakeWebSocket.created.length;
    const done = env.setup();
    done.catch(() => undefined);
    await vi.waitFor(() => expect(FakeWebSocket.created).toHaveLength(dialed + 1));
    return { done };
  }

  function serveDevice(allocationId: string): ServedDevice {
    const seen: ServedDevice = { located: [], steps: [] };
    const server = connectFakeServer();
    server.peer.onNotify({
      method: '$/log',
      handler: (params) => {
        const { phase, name } = params as LogFrame;
        if (phase === 'begin' && name !== undefined) seen.steps.push(name);
      },
    });
    server.onRequest('allocateDevice', async () => ({ ...allocation, allocationId }));
    server.onRequest('setLocation', async (params) => {
      seen.located.push((params as DeviceParams).allocationId);
      return null;
    });
    return seen;
  }

  async function openWorker(): Promise<DetoxCircusEnvironment> {
    const env = makeEnvironment();
    const { done } = await setupUntilDial(env);
    serveDevice('alloc-1');
    await done;
    return env;
  }

  const runRows = (): string[] => {
    const file = path.join(path.dirname(process.env.DETOX_CONFIG_SNAPSHOT_PATH as string), 'runs', `${process.pid}.jsonl`);
    return readFileSync(file, 'utf8').trim().split('\n');
  };

  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    warn.mockRestore();
  });

  it('the running file keeps its connection errors; the next file gets a new session, device, run row and file step', async () => {
    const first = await openWorker();
    device.appLaunchArgs.shared.modify({ mock: 'on' });
    FakeWebSocket.created[0].close(4001, 'keepalive');
    for (let call = 0; call < 2; call++) {
      await expect(device.setLocation(1, 2)).rejects.toMatchObject({ code: DetoxErrorCode.DETOX_SESSION_EXPIRED });
    }
    expect(FakeWebSocket.created).toHaveLength(1);
    await first.teardown();

    const second = makeEnvironment();
    // What a `setupFiles` module does: after construction, before `setup()`.
    device.appLaunchArgs.modify({ own: 'yes' });
    const { done } = await setupUntilDial(second);
    const seen = serveDevice('alloc-2');
    await done;
    await expect(device.setLocation(1, 2)).resolves.toBeUndefined();
    expect(seen).toEqual({ located: ['alloc-2'], steps: ['/tmp/hygiene.test.js'] });
    expect(device.appLaunchArgs.get()).toEqual({ mock: 'on', own: 'yes' });
    expect(runRows()).toHaveLength(2);
    expect(warn).toHaveBeenCalledTimes(1);
    await second.teardown();

    const third = makeEnvironment();
    await third.setup();
    expect(FakeWebSocket.created).toHaveLength(2);
    await third.teardown();
  });

  it('a server that stays down fails each file typed, after one dial per file', async () => {
    const first = await openWorker();
    FakeWebSocket.created[0].close(1001, 'Server shutting down');
    await first.teardown();

    for (const dials of [2, 3]) {
      const env = makeEnvironment();
      const { done } = await setupUntilDial(env);
      FakeWebSocket.created.at(-1)?.failToConnect(new Error('ECONNREFUSED'));
      await expect(done).rejects.toMatchObject({ code: DetoxErrorCode.DETOX_SERVER_UNREACHABLE });
      expect(FakeWebSocket.created).toHaveLength(dials);
      expect(box.state).toBeUndefined();
      await env.teardown();
    }
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('a connection that closes during init fails that file and leaves the box empty', async () => {
    const env = makeEnvironment();
    const { done } = await setupUntilDial(env);
    connectFakeServer().onRequest('allocateDevice', () => {
      FakeWebSocket.created[0].close(1006);
      return new Promise(() => undefined);
    });
    await expect(done).rejects.toMatchObject({ code: DetoxErrorCode.DETOX_CONNECTION_LOST });
    expect(box.state).toBeUndefined();
    await env.teardown();
  });

  it('globalTeardown after a close resolves and empties the box', async () => {
    const env = await openWorker();
    FakeWebSocket.created[0].close(1006);
    await env.teardown();
    await expect(globalTeardown()).resolves.toBeUndefined();
    expect(box.state).toBeUndefined();
  });
});
