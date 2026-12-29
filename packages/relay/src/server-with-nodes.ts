/**
 * `detox server` with `server.nodes`: one process and one address for this
 * Mac's simulators and those of other Detox Servers.
 *
 * Two listeners in one process. The public one is the relay, on the
 * operator's host, port and token. This Mac's own server listens on a free
 * loopback port with a token minted per start, and is the first node of the
 * relay. Both halves share one blob store: an uploaded app is on disk once,
 * and the relay's presence check on the local node is always a hit.
 *
 * With `maxPool: 0` this machine has no simulators to offer: there is no
 * local server, only the public half.
 */
import {
  BlobStore,
  KEEPALIVE_OFF,
  createDetoxRemoteServer,
  generateToken,
  type DetoxRemoteServer,
  type ServerDeps,
} from '@detox-remote/server';

import { relayError, relayLog } from './log';
import { findSelfDialNode, NodesConfigError, parseNodesConfig, selfHostsOf, type RelayNodeConfig } from './nodes';
import { createDetoxRelay, DEFAULT_HOST } from './relay';
import { dialNodeChannel } from './upstream';

export interface ServerWithNodesDeps extends ServerDeps {
  /** The other servers. This Mac is not in the list: it is always the first node. */
  nodes: readonly RelayNodeConfig[];
}

const LOCAL_NODE_NAME = 'local';
const LOOPBACK = '127.0.0.1';

export async function createServerWithNodes({ nodes, ...deps }: ServerWithNodesDeps): Promise<DetoxRemoteServer> {
  const { host = DEFAULT_HOST, port, auth, keepalive, logs, logLevel } = deps;
  const localAuth = { type: 'static-token', token: generateToken() } as const;
  // A bad roster fails before anything opens.
  const others = parseNodesConfig(JSON.stringify(nodes));
  if (others.some((node) => node.name === LOCAL_NODE_NAME)) {
    throw new NodesConfigError(`server.nodes: the name "${LOCAL_NODE_NAME}" is taken by this Mac, pick another one`);
  }

  const blobStore = deps.blobStore ?? (await BlobStore.open(deps.blobs));
  const local =
    deps.maxPool === 0
      ? undefined
      : await createDetoxRemoteServer({
          ...deps,
          blobStore,
          host: LOOPBACK,
          port: 0,
          auth: localAuth,
          // Both ends live in this process: the client's silence is judged at the public listener.
          keepalive: KEEPALIVE_OFF,
        });

  try {
    const front = await createDetoxRelay({
      port,
      host,
      auth,
      keepalive,
      nodes: others,
      localNode: local && {
        name: LOCAL_NODE_NAME,
        url: `ws://${LOOPBACK}:${String(local.port)}`,
        token: localAuth.token,
      },
      blobStore,
      // One live log store per root, so an overridden root needs a sibling.
      logs: { ...logs, root: logs?.root === undefined ? undefined : `${logs.root}-relay` },
      logLevel,
    });
    const self = findSelfDialNode(others, front.port, selfHostsOf(host));
    if (self !== undefined) {
      await front.close();
      throw new NodesConfigError(
        `server.nodes: "${self.name}" (${self.url}) is this server's own address. ` +
          "Remove it: this Mac's simulators are always included.",
      );
    }
    for (const node of others) void reportNode(node);

    let closing: Promise<void> | undefined;
    return {
      get port() {
        return front.port;
      },
      get host() {
        return front.host;
      },
      close() {
        // The front goes first: it ends every session, and the local server then reclaims its devices.
        closing ??= front.close().finally(() => local?.close());
        return closing;
      },
    };
  } catch (err) {
    await local?.close();
    throw err;
  }
}

/**
 * One dial per node at startup, for the operator: a wrong address or token
 * shows here and not in the first test run, and macOS asks for Local Network
 * access now. An unreachable node does not stop the start; it is dialed
 * again when a client asks for a device.
 */
async function reportNode(node: RelayNodeConfig): Promise<void> {
  try {
    const channel = await dialNodeChannel(node);
    channel.close();
    relayLog(`node "${node.name}" (${node.url}) is ready`);
  } catch (err) {
    relayError(err instanceof Error ? err.message : String(err));
  }
}
