/**
 * `detox.signal`: aborted when the session ends, with the typed reason of
 * whatever ended it first.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { connect, type DetoxConnectOptions } from '../../client';
import { AbortError, DetoxConnectionError, DetoxErrorCode } from '../errors';
import { FakeWebSocket, createFakeServer } from './helpers/fake-transport';

vi.mock('ws', async () => {
  const { FakeWebSocket: FakeWebSocketCtor } = await import('./helpers/fake-transport');
  return { default: FakeWebSocketCtor };
});

async function openSession(options: Omit<DetoxConnectOptions, 'server'> = {}) {
  const pending = connect({ server: 'ws://fake-host/detox', ...options });
  const socket = FakeWebSocket.created.at(-1) as FakeWebSocket;
  socket.open();
  const session = await pending;
  const aborted = vi.fn();
  session.signal.addEventListener('abort', aborted);
  return { session, socket, aborted };
}

describe('detox.signal', () => {
  beforeEach(() => {
    FakeWebSocket.created.length = 0;
  });

  it('is not aborted on a live session', async () => {
    const { session, aborted } = await openSession();
    expect(session.signal.aborted).toBe(false);
    expect(aborted).not.toHaveBeenCalled();
    await session.disconnect();
  });

  it.each([
    [1001, 'DETOX_CONNECTION_LOST'],
    [4001, 'DETOX_SESSION_EXPIRED'],
    [4002, 'DETOX_VERSION_SKEW'],
  ] as const)('aborts on a server-side close %i with %s, as the pending call rejects', async (closeCode, codeName) => {
    const { session, socket, aborted } = await openSession();
    const server = createFakeServer(socket);
    server.onRequest('allocateDevice', () => new Promise(() => undefined));
    const call = session.allocateDevice({ type: 'ios.simulator' }).catch((error: unknown) => error);
    await new Promise((resolve) => setImmediate(resolve));

    socket.close(closeCode, 'bye');

    const reason = session.signal.reason as DetoxConnectionError;
    expect(reason).toBeInstanceOf(DetoxConnectionError);
    expect(reason).toMatchObject({ code: DetoxErrorCode[codeName], details: { closeCode }, message: 'Channel closed: bye' });
    expect(await call).toMatchObject({ code: reason.code, details: reason.details, message: reason.message });
    expect(aborted).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['disconnect()', (session: AsyncDisposable & { disconnect(): Promise<void> }) => session.disconnect()],
    ['async disposal', async (session: AsyncDisposable) => session[Symbol.asyncDispose]()],
  ])('aborts with AbortError on %s', async (_name, end) => {
    const { session, aborted } = await openSession();
    await end(session);
    expect(session.signal.reason).toBeInstanceOf(AbortError);
    expect(session.signal.reason).toMatchObject({ code: DetoxErrorCode.DETOX_ABORTED });
    expect((session.signal.reason as AbortError).cause).toBeUndefined();
    expect(aborted).toHaveBeenCalledTimes(1);
  });

  it('aborts with AbortError carrying the reason of the connect signal', async () => {
    const controller = new AbortController();
    const cause = new Error('the run is over');
    const { session, aborted } = await openSession({ signal: controller.signal });

    controller.abort(cause);

    expect(session.signal.reason).toBeInstanceOf(AbortError);
    expect((session.signal.reason as AbortError).cause).toBe(cause);
    expect(aborted).toHaveBeenCalledTimes(1);
  });

  it('keeps the first reason: a close, then disconnect()', async () => {
    const { session, socket, aborted } = await openSession();
    socket.close(1001, 'Server shutting down');
    const first: unknown = session.signal.reason;
    await session.disconnect();
    expect(session.signal.reason).toBe(first);
    expect(first).toMatchObject({ code: DetoxErrorCode.DETOX_CONNECTION_LOST });
    expect(aborted).toHaveBeenCalledTimes(1);
  });

  it('keeps the first reason: disconnect(), then a close', async () => {
    const { session, socket, aborted } = await openSession();
    await session.disconnect();
    socket.close(1006);
    expect(session.signal.reason).toMatchObject({ code: DetoxErrorCode.DETOX_ABORTED });
    expect(aborted).toHaveBeenCalledTimes(1);
  });
});
