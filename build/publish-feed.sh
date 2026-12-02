#!/usr/bin/env bash
# miniMall Studio's OWN update feed, the one src/updater.js reads:
#   https://eurobuddha.com/pandaapps/minimall-studio.json
# Same shape as minimaCore Desktop's feed (copied from pandamonium-desktop's scripts/publish-pandamonium-feed.sh).
# Run it AFTER `gh release create v<ver>` with all three installers attached: every row's file is downloaded
# from that release and hashed here, so a row is only written for bytes that are really there.
# The platforms are exactly the three the store publishes — all of them or nothing (exit 1):
#   mac-arm64         miniMall-Studio-<ver>-mac.dmg
#   win-x64           miniMall-Studio-<ver>-Setup.exe   (the NSIS install; src/updater.js picks it when installed)
#   win-x64-portable  miniMall-Studio-<ver>.exe         (the standalone .exe)
# The mac DMG must pass build/verify-mac.sh (signed, notarized, stapled) or nothing is published.
# Usage: build/publish-feed.sh <ver> "<release notes>"
set -euo pipefail
cd "$(dirname "$0")/.."
VER="${1:?version, e.g. 0.1.4}"; NOTES="${2:-miniMall Studio $VER}"
HOST="${STORE_HOST:-root@eurobuddha.com}"
REMOTE_DIR="/var/www/html/pandaapps"
BASE="https://github.com/eurobuddha/minimall-core/releases/download/v$VER"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
FEED="$TMP/minimall-studio.json"
ROWS=""
for pair in "mac-arm64:miniMall-Studio-$VER-mac.dmg" "win-x64:miniMall-Studio-$VER-Setup.exe" "win-x64-portable:miniMall-Studio-$VER.exe"; do
  key="${pair%%:*}"; name="${pair#*:}"; url="$BASE/$name"
  curl -fsSL -o "$TMP/$name" "$url" || { echo "$name is not on release v$VER - refusing to write a partial feed"; exit 1; }
  # The mac row is written only for a DMG that is Developer ID signed, notarized and stapled (app and dmg) —
  # checked on the very bytes the release serves, not on a local build.
  if [ "$key" = "mac-arm64" ]; then
    bash build/verify-mac.sh "$TMP/$name" || { echo "$name on release v$VER fails build/verify-mac.sh - refusing to publish the feed"; exit 1; }
  fi
  sha="$(shasum -a 256 "$TMP/$name" | cut -d' ' -f1)"; size="$(wc -c < "$TMP/$name" | tr -d ' ')"
  echo "$key: $name sha256 $sha ($size bytes)"
  ROWS="$ROWS$key $url $sha $size\n"
done
printf '%b' "$ROWS" | python3 -c '
import json, sys, datetime
ver, notes, out = sys.argv[1], sys.argv[2], sys.argv[3]
plat = {}
for line in sys.stdin.read().split("\n"):
    if not line.strip(): continue
    key, url, sha, size = line.split(" ")
    plat[key] = {"file": url, "sha256": sha, "size": int(size)}
assert sorted(plat) == ["mac-arm64", "win-x64", "win-x64-portable"], plat
json.dump({"app": "miniMall Studio", "version": ver, "date": datetime.date.today().isoformat(), "notes": notes, "platforms": plat},
          open(out, "w"), indent=2)
' "$VER" "$NOTES" "$FEED"
# Upload beside the live file, then rename over it: an app checking mid-upload reads the old feed or the new one,
# never half of one.
ssh "$HOST" "mkdir -p $REMOTE_DIR"
scp -q "$FEED" "$HOST:$REMOTE_DIR/minimall-studio.json.tmp"
ssh "$HOST" "mv -f $REMOTE_DIR/minimall-studio.json.tmp $REMOTE_DIR/minimall-studio.json"
# The live feed must be exactly what was written here — version, every file url, every sha256 and size.
curl -fsSL -H 'Cache-Control: no-cache' -o "$TMP/live.json" https://eurobuddha.com/pandaapps/minimall-studio.json
python3 - "$FEED" "$TMP/live.json" "$VER" <<'PY'
import json, sys
want, live, ver = json.load(open(sys.argv[1])), json.load(open(sys.argv[2])), sys.argv[3]
for k, row in sorted(live.get("platforms", {}).items()):
    print("live", k, row.get("file"), "sha256", row.get("sha256"), row.get("size"))
if live != want or live.get("version") != ver:
    print("LIVE FEED DIFFERS FROM WHAT WAS WRITTEN"); sys.exit(1)
print("LIVE FEED VERIFIED: version", ver, "- all three platforms, sha256 rows match")
PY
