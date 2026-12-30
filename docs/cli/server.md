# detox server

Starts a Detox server on this Mac. Jest runs where you run `detox test`. The server owns the iOS simulators: it boots them, installs and launches the app, and sends it the test's actions and expectations.

```bash
npx detox server [options]
```

| Option                       | Env                         | Description                                                            |
| ---------------------------- | --------------------------- | ---------------------------------------------------------------------- |
| --host \<address\>           | DETOX_SERVER_HOST           | Interface to bind. Default: `127.0.0.1`. Use `0.0.0.0` to accept connections from the LAN. |
| --port \<port\>              | DETOX_SERVER_PORT           | Port to listen on. Default: `8080`. `0` picks a free port.             |
| --token \<token\>            | DETOX_SERVER_TOKEN          | Bearer token that clients must send. At least 8 characters. Prefer the env var: a command line is visible to every process on the machine. |
| --max-pool \<n\>             | DETOX_SERVER_MAX_POOL       | Maximum number of simulators. Default: `4`.                            |
| --device-ownership \<mode\>  | DETOX_SERVER_DEVICE_OWNERSHIP | Simulators no test holds. `all`: the server hands them out, counts booted ones toward `--max-pool` and shuts them down when it needs room. `none`: the server hands them out and shuts none down. Default: `all`. The local server of `detox test` uses `none`. |
| --log-level \<level\>        | DETOX_SERVER_LOG_LEVEL      | `error`, `warn`, `info` or `debug`. Default: `info`.                   |
| --help                       |                             | Show all options.                                                      |
| --restart                    |                             | Restart the local server that `detox test` starts, also when it has active sessions. It sends SIGTERM, then SIGKILL if the server does not exit in 10 s. Its pool is sized to this Mac. Cannot be combined with the other options. |

When the server is ready, it prints the URL that clients use:

```plain text
Server listening on ws://192.168.1.20:8080 (maxPool=4, auth on)
```

Put that URL in [`client.server`](../config/client.mdx#clientserver-string) and the token in `client.token`.

The [`server` section](../config/server.mdx) of the Detox config sets the same options.

## Several Macs

One `detox server` can hand out the simulators of several Macs. List the other Macs in `server.nodes` on the Mac that clients connect to:

```json title="~/.detoxrc.json"
{
  "server": {
    "host": "0.0.0.0",
    "port": 8080,
    "maxPool": 4,
    "auth": { "type": "static-token", "token": "…" },
    "nodes": [
      { "name": "mac-2", "url": "ws://192.168.1.21:8080", "token": "…" }
    ]
  }
}
```

Run `npx detox server` in the folder of this file or below it. Run a plain `detox server`, without `nodes`, on every other Mac.

- Do not list this Mac. Its simulators are always included, and clients get them first.
- `token` in `nodes` is the token of that Mac's server. A server that accepts connections from the network always has one.
- At startup the server connects to each Mac in the list and prints if it is ready. On macOS, allow Local Network access when the system asks.
- A Mac that is down does not stop the server. Clients get the simulators of the other Macs.
- `logRetention`, `logBudget` and `blobBudget` apply to this Mac.

### A machine without simulators

A Linux host, for example, can be the one address for several Macs. Set `maxPool` to `0`: the server then hands out only the simulators of the servers in `nodes`.

```json title="~/.detoxrc.json"
{
  "server": {
    "host": "0.0.0.0",
    "maxPool": 0,
    "auth": { "type": "static-token", "token": "…" },
    "nodes": [
      { "name": "mac-1", "url": "ws://192.168.1.20:8080", "token": "…" },
      { "name": "mac-2", "url": "ws://192.168.1.21:8080", "token": "…" }
    ]
  }
}
```

## Access

- Without a token, the server starts only on `127.0.0.1`, `::1` or `localhost`. To accept connections from other machines, set a token of at least 8 characters.
- The server refuses requests from web pages. Without a token it accepts only requests addressed to `localhost`, `127.0.0.1` or `[::1]`.

Run `npx detox server --help` for all options.

On a Mac without a Detox project, use the package name: `npx -y @jensoft-net/detox server`.
