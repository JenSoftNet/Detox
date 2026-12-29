#!/usr/bin/env bash
# Install a detox tarball on the farm Macs over ssh, or check that they run it.
#   scripts/farm/deploy.sh install detox-x.y.z.tgz
#   scripts/farm/deploy.sh verify  detox-x.y.z.tgz
# FARM_NODES        "name=user@host ..."
# FARM_SSH_KEY      private key, bound on each Mac to scripts/farm/node-install.sh
# FARM_KNOWN_HOSTS  known_hosts lines of the Macs
# The nodes run in parallel. Exits 0 when every node reports the tarball's sha256.
set -euo pipefail
action=${1:?install or verify}
tgz=${2:?tarball}
[[ $action == install || $action == verify ]] || { echo "Unknown action: $action" >&2; exit 2; }
[[ $# == 2 && -f $tgz ]] || { echo "Expected one tarball, got: ${*:2}" >&2; exit 2; }
: "${FARM_NODES:?}" "${FARM_SSH_KEY:?}" "${FARM_KNOWN_HOSTS:?}"
sha=$(sha256sum "$tgz" | cut -d' ' -f1)

dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
(umask 077; printf '%s\n' "$FARM_SSH_KEY" > "$dir/key")
printf '%s\n' "$FARM_KNOWN_HOSTS" > "$dir/known_hosts"
ssh_options=(-F /dev/null -i "$dir/key" -o IdentitiesOnly=yes -o BatchMode=yes
  -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=$dir/known_hosts"
  -o ConnectTimeout=20 -o ServerAliveInterval=30 -o ServerAliveCountMax=4)

# The node is done when ssh succeeds and the node names this sha256.
node_run() { # name target
  local input=/dev/null
  [[ $action == verify ]] || input=$tgz
  ssh "${ssh_options[@]}" "$2" "$action $sha" < "$input" 2>&1 | tee "$dir/$1.log" | sed -u "s/^/[$1] /" || return 1
  grep -qxF "farm-node: ok $sha" "$dir/$1.log"
}

echo "farm: $action $sha"
names=() pids=()
for node in $FARM_NODES; do
  node_run "${node%%=*}" "${node#*=}" &
  names+=("${node%%=*}") pids+=($!)
done

rc=0 rows=
for i in "${!pids[@]}"; do
  if wait "${pids[$i]}"; then result=ok; else result=failed rc=1; fi
  echo "farm: ${names[$i]}: $result"
  rows+="| ${names[$i]} | $result |"$'\n'
done
if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then
  printf '### Farm %s\n\nTarball sha256: `%s`\n\n| Node | Result |\n| --- | --- |\n%s\n' "$action" "$sha" "$rows" >> "$GITHUB_STEP_SUMMARY"
fi
exit "$rc"
