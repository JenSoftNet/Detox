#!/bin/bash
# Forced ssh command of a farm Mac: installs a given detox tarball on this node.
# Runs as the user of the node. Install it root-owned and name it in authorized_keys:
#   restrict,from="100.64.0.0/10",command="/usr/local/libexec/detox-farm-install" ssh-ed25519 AAAA... farm-ci
# The client asks for one of:
#   install <sha256>   the tarball comes on stdin
#   verify <sha256>    checks what the node runs now
# The launchd job of the node installs the tarball named in $F/next when it starts,
# and restarts the server when it exits. Success is the line "farm-node: ok <sha256>".
set -euo pipefail

F=${FARM_DIR:-$HOME/farm}
PORT=${FARM_PORT:-8765}
IDLE_WAIT=${FARM_IDLE_WAIT:-1800}   # seconds to wait for running sessions to end
START_WAIT=${FARM_START_WAIT:-900}  # seconds for the install and the start of the server
SETTLE=${FARM_SETTLE:-20}           # seconds the new server has to stay up
POLL=${FARM_POLL:-5}
BLOBS=$HOME/Library/Caches/detox-server/blobs/sha256
export PATH="$F/node/bin:/opt/homebrew/bin:${PATH:-}:/usr/bin:/bin:/usr/sbin:/sbin"

say() { echo "farm-node: $*"; }
die() { echo "farm-node: $*" >&2; exit 1; }

request=${SSH_ORIGINAL_COMMAND:-$*}
pattern='^(install|verify) ([0-9a-f]{64})$'
[[ $request =~ $pattern ]] || die "refused: expected 'install <sha256>' or 'verify <sha256>'"
action=${BASH_REMATCH[1]}
sha=${BASH_REMATCH[2]}
cd "$F" || die "no farm directory $F"

sha_of() { shasum -a 256 "$1" | cut -d' ' -f1; }

# The server: the process that listens on the port, and the address it listens on.
pid= address=
find_server() {
  local found
  found=$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -Fpn 2>/dev/null || true)
  pid=$(sed -n 's/^p//p' <<<"$found" | head -1)
  address=$(sed -n 's/^n//p' <<<"$found" | head -1)
  address=${address/#\*/127.0.0.1}
}

# GET /v1/runs of the server. The token goes to curl on stdin, out of the process list.
runs() {
  printf 'Authorization: Bearer %s\n' "$(cat token)" |
    curl -fsS --max-time 10 -H @- "http://$address/v1/runs" 2>/dev/null
}

# Sets `problem` to what differs from "this node runs <sha>", or to nothing.
problem=
check() {
  local link actual
  find_server
  [[ -n $pid ]] || { problem="no server listens on port $PORT"; return; }
  runs >/dev/null || { problem="the server does not answer /v1/runs"; return; }
  # Read after the answer: a failed install or a rollback serves the old build on the same port.
  link=$(readlink current || true)
  [[ $link == "builds/$sha" ]] || { problem="current is ${link:-missing}, expected builds/$sha"; return; }
  [[ -x current/node_modules/.bin/detox ]] || { problem="current has no detox command"; return; }
  actual=$(sha_of current/detox.tgz 2>/dev/null || true)
  [[ $actual == "$sha" ]] || { problem="installed tarball has sha256 ${actual:-none}, expected $sha"; return; }
  problem=
}

if [[ $action == verify ]]; then
  check
  [[ -z $problem ]] || die "$problem"
  say "ok $sha"
  exit 0
fi

# A launcher without a build sleeps: end the sleep, so launchd starts the launcher again.
wake_launcher() { pkill -U "$(id -u)" -f '^sleep 3600$' 2>/dev/null || true; }

lock=$F/install.lock
tmp= aside= locked=
cleanup() {
  [[ -z $tmp ]] || rm -f "$tmp"
  # A build moved aside returns when nothing took its place.
  if [[ -n $aside && -d $aside ]]; then
    if [[ -d builds/$sha ]]; then rm -rf "$aside"; else mv "$aside" "builds/$sha"; wake_launcher; fi
  fi
  [[ -z $locked ]] || rm -rf "$lock"
}
trap cleanup EXIT

# The whole tarball arrives and is checked before this install takes the lock.
mkdir -p "$BLOBS" builds
tmp=$(mktemp "$BLOBS/.upload.XXXXXX")
cat > "$tmp"
received=$(sha_of "$tmp")
[[ $received == "$sha" ]] || die "received sha256 $received, expected $sha"
say "received $sha"

# One install at a time. A cancelled run can leave its install working here, so wait for it.
deadline=$(( $(date +%s) + IDLE_WAIT + START_WAIT ))
until mkdir "$lock" 2>/dev/null; do
  holder=$(cat "$lock/pid" 2>/dev/null || true)
  [[ -n $holder ]] || { sleep "$POLL"; holder=$(cat "$lock/pid" 2>/dev/null || true); }
  if [[ -z $holder ]] || ! kill -0 "$holder" 2>/dev/null; then
    rm -rf "$lock"
    continue
  fi
  (( $(date +%s) < deadline )) || die "another install is still running (pid $holder)"
  say "waiting for another install (pid $holder)"
  sleep "$POLL"
done
locked=1
echo $$ > "$lock/pid"
mv "$tmp" "$BLOBS/$sha"
tmp=

# Let running sessions finish.
wait_idle() {
  local deadline body active
  deadline=$(( $(date +%s) + IDLE_WAIT ))
  while :; do
    find_server
    [[ -n $pid ]] || break
    body=$(runs) || break
    active=$(node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(0)).filter((r) => !r.endedAt).length))' <<<"$body")
    [[ $active != 0 ]] || break
    (( $(date +%s) < deadline )) || die "$active session(s) still running after ${IDLE_WAIT}s"
    say "waiting for $active session(s)"
    sleep "$POLL"
  done
}

# Stops the server; launchd starts the launcher again, which takes `next`.
restart_server() {
  say "restarting the server (pid $1)"
  rm -f crashes last_start   # this restart is not a crash
  kill "$1" 2>/dev/null || true
  for _ in $(seq 1 30); do kill -0 "$1" 2>/dev/null || break; sleep 1; done
  if kill -0 "$1" 2>/dev/null; then kill -9 "$1" 2>/dev/null || true; fi
}

wait_idle

# A build directory without its tarball is installed again.
if [[ -d builds/$sha && "$(sha_of "builds/$sha/detox.tgz" 2>/dev/null || true)" != "$sha" ]]; then
  aside=$F/builds/.aside.$sha
  rm -rf "$aside"
  mv "builds/$sha" "$aside"
fi

printf '%s\n' "$sha" > next
find_server
old=$pid
if [[ -n $old ]]; then
  restart_server "$old"
else
  rm -f crashes last_start
  say "no server is listening; waiting for launchd to start it"
  wake_launcher
fi

deadline=$(( $(date +%s) + START_WAIT ))
again=
while :; do
  check
  if [[ -z $problem && $pid != "$old" ]]; then
    first=$pid
    sleep "$SETTLE"
    check
    [[ -z $problem && $pid == "$first" ]] && break
    problem=${problem:-the server restarted again}
  fi
  # The launcher takes `next` before it starts the server. A new server on another build while
  # `next` is still there started for an earlier `next`: restart it once, so the launcher takes this one.
  if [[ -z $again && -e next && -n $pid && $pid != "$old" && "$(readlink current || true)" != "builds/$sha" ]]; then
    again=1
    wait_idle
    old=$pid
    [[ -z $old ]] || restart_server "$old"
    deadline=$(( $(date +%s) + START_WAIT ))
    continue
  fi
  # `next` is gone once the launcher has taken it; another build in `current` then means it kept the old one.
  if [[ ! -e next && -n $pid && $pid != "$old" && "$(readlink current || true)" != "builds/$sha" ]]; then
    die "$problem (see $F/logs)"
  fi
  (( $(date +%s) < deadline )) || die "${problem:-the old server is still listening} (see $F/logs)"
  sleep "$POLL"
done
say "ok $sha"
