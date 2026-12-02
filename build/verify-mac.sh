#!/usr/bin/env bash
# verify-mac.sh <miniMall-Studio-x.y.z-mac.dmg> — prove a miniMall Studio DMG installs cleanly on any Mac:
# Developer ID signature with hardened runtime (strict deep verify), Gatekeeper's own assessment, and
# notarization tickets stapled to the DMG AND to the app inside it (so both verify offline).
# Exits non-zero on the first failure. Adapted from maxima's desktop/verify-mac.sh. Called by build-mac.sh after
# a signed build and by publish-feed.sh on the DMG downloaded from the release, before its feed row is written.
# codesign output is captured into variables first: `codesign | grep -q` under pipefail fails on a PASSING
# check (grep closes the pipe early and codesign dies with SIGPIPE).
set -euo pipefail
DMG="${1:?usage: verify-mac.sh <dmg>}"
[ -f "$DMG" ] || { echo "no such dmg: $DMG"; exit 1; }
echo "== dmg: $DMG"
DINFO=$(codesign -dv --verbose=2 "$DMG" 2>&1 || true)
echo "$DINFO" | grep -q 'Authority=Developer ID Application' || { echo "FAIL: dmg container not signed with Developer ID Application"; exit 1; }
codesign --verify --strict "$DMG" && echo "ok: dmg container signature verified"
xcrun stapler validate "$DMG" || { echo "FAIL: no notarization ticket stapled to the dmg"; exit 1; }
# With Gatekeeper's assessments turned off (spctl --master-disable), spctl prints "accepted" for anything and adds
# "override=security disabled": that verdict proves nothing. Releases are built on such a Mac, so this does not
# fail — it warns loudly, and the signature, the "Notarized Developer ID" source and the stapled tickets (all
# checked regardless) carry the gate. GATEKEEPER_STRICT=1 makes it a failure.
gatekeeper_off() {
  echo "$1" | grep -q 'override=security disabled' || return 0
  GK_OFF=1
  echo "!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!"
  echo "!! WARNING: Gatekeeper assessments are DISABLED on this Mac (override=security disabled)."
  echo "!! spctl's 'accepted' for $2 is NOT a Gatekeeper decision. Check on a Mac with it on."
  echo "!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!"
  [ "${GATEKEEPER_STRICT:-}" != "1" ] || { echo "FAIL: GATEKEEPER_STRICT=1 and Gatekeeper is off"; exit 1; }
}
DASSESS=$(spctl -a -t open --context context:primary-signature -v "$DMG" 2>&1 || true)
echo "$DASSESS"
gatekeeper_off "$DASSESS" "the dmg"
echo "$DASSESS" | grep -q 'accepted' || { echo "FAIL: Gatekeeper rejects the dmg"; exit 1; }
echo "$DASSESS" | grep -q 'Notarized Developer ID' || { echo "FAIL: Gatekeeper does not see a notarized Developer ID dmg"; exit 1; }
MNT=$(mktemp -d)
hdiutil attach -quiet -nobrowse -readonly -mountpoint "$MNT" "$DMG"
trap 'hdiutil detach -quiet "$MNT" || true; rmdir "$MNT" 2>/dev/null || true' EXIT
APP="$MNT/miniMall Studio.app"
[ -d "$APP" ] || { echo "FAIL: no miniMall Studio.app inside the dmg"; exit 1; }
echo "== app: $APP"
INFO=$(codesign -dv --verbose=2 "$APP" 2>&1 || true)
echo "$INFO" | grep -E 'Authority=Developer ID Application|TeamIdentifier|flags=' || true
echo "$INFO" | grep -q 'Authority=Developer ID Application' || { echo "FAIL: app not signed with Developer ID Application"; exit 1; }
echo "$INFO" | grep -q 'flags=.*runtime' || { echo "FAIL: hardened runtime not enabled"; exit 1; }
codesign --verify --deep --strict --verbose=1 "$APP" || { echo "FAIL: codesign strict deep verify"; exit 1; }
xcrun stapler validate "$APP" || { echo "FAIL: no notarization ticket stapled to the app inside the dmg"; exit 1; }
ASSESS=$(spctl --assess --type execute -v "$APP" 2>&1 || true)
echo "$ASSESS"
gatekeeper_off "$ASSESS" "the app"
echo "$ASSESS" | grep -q 'accepted' || { echo "FAIL: Gatekeeper rejects the app"; exit 1; }
echo "$ASSESS" | grep -q 'Notarized Developer ID' || { echo "FAIL: Gatekeeper does not see a notarized Developer ID app"; exit 1; }
if [ -n "${GK_OFF:-}" ]; then echo "ALL OK except the Gatekeeper verdict, which this Mac cannot give (assessments disabled) — $DMG"
else echo "ALL OK — $DMG installs cleanly on any Mac"; fi
