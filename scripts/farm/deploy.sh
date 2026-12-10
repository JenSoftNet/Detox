#!/usr/bin/env bash
# Make a self-redeploying farm node run a given detox tarball (see packages/server FarmConfig).
#   FARM_URL=http://100.103.34.36:8765 DETOX_SERVER_TOKEN=... scripts/farm/deploy.sh detox-x.y.z.tgz
# Uploads the tarball to the blob lane, asks the node to drain, and waits until
# /v1/farm/status reports the tarball's sha256. A no-op when it already does.
set -euo pipefail
tgz=$1
: "${FARM_URL:?}" "${DETOX_SERVER_TOKEN:?}"
timeout_s=${FARM_DEPLOY_TIMEOUT:-1800}
sha=$(sha256sum "$tgz" | cut -d' ' -f1)
auth=(-H "Authorization: Bearer $DETOX_SERVER_TOKEN")
status() { curl -fsS --max-time 10 "${auth[@]}" "$FARM_URL/v1/farm/status" 2>/dev/null || true; }
field() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const v=JSON.parse(s)[process.argv[1]];console.log(v===undefined?"":v)}catch{console.log("")}})' "$1"; }

deadline=$(( $(date +%s) + timeout_s ))
echo "farm: want $sha"
while :; do
  st=$(status)
  ver=$(field version <<<"$st"); draining=$(field draining <<<"$st")
  if [[ $ver == "$sha" && $draining != true ]]; then echo "farm: running $sha"; exit 0; fi
  (( $(date +%s) < deadline )) || { echo "farm: timed out; last status: ${st:-unreachable}" >&2; exit 1; }
  if [[ -n $st && $draining != true ]]; then
    echo "farm: running ${ver:-?}, $(field activeSessions <<<"$st") active session(s); uploading"
    code=$(curl -sS -o /dev/null -w '%{http_code}' -X PUT "${auth[@]}" --data-binary "@$tgz" \
      -H 'Content-Type: application/octet-stream' "$FARM_URL/v1/blobs/sha256/$sha")
    [[ $code == 200 || $code == 201 ]] || { echo "farm: upload refused ($code)" >&2; exit 1; }
    code=$(curl -sS -o /dev/null -w '%{http_code}' -X POST "${auth[@]}" -d "{\"next\":\"$sha\"}" "$FARM_URL/v1/farm/drain")
    [[ $code == 202 ]] || { echo "farm: drain refused ($code)" >&2; exit 1; }
    echo "farm: draining for $sha"
  fi
  sleep 10
done
