#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# miniMall Studio — macOS .app builder
# Run from the project root: npm run build:mac
# ─────────────────────────────────────────────────────────────────────────────
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
APP_NAME="miniMall Studio"
BINARY_NAME="minimerch-studio"
VERSION="$(node -p "require('$PROJECT_DIR/package.json').version")"   # the one version: package.json
OUT_DIR="$PROJECT_DIR/release"
APP_DIR="$OUT_DIR/$APP_NAME.app"

echo ""
echo "╔═══════════════════════════════════════════════════════════╗"
echo "║         miniMall Studio — macOS build                   ║"
echo "╚═══════════════════════════════════════════════════════════╝"
echo ""

# ── 1. Check prerequisites ────────────────────────────────────────────────────
if ! command -v node &> /dev/null; then
    echo "❌  Node.js not found. Please install Node.js 18+ first."
    exit 1
fi

cd "$PROJECT_DIR"

# Install @yao-pkg/pkg if not present
if ! npx --no-install @yao-pkg/pkg --version &> /dev/null 2>&1; then
    echo "📦  Installing @yao-pkg/pkg..."
    npm install --save-dev @yao-pkg/pkg
fi

# ── 2. Clean this version's Mac build only — every earlier version's DMG and the .exe files are kept ──
rm -rf "$OUT_DIR/miniMall Studio.app" "$OUT_DIR/miniMall-Studio-$VERSION-mac.dmg"
mkdir -p "$OUT_DIR"
echo "✓  Output directory: $OUT_DIR"

# ── 3. Compile with pkg ───────────────────────────────────────────────────────
echo ""
echo "🔨  Compiling binary (this takes a minute on first run)..."

# Write a temporary pkg config that explicitly declares the entry point and assets.
# This ensures web/ and template/ are bundled into the snapshot correctly.
cat > "$PROJECT_DIR/pkg.config.json" << 'PKGEOF'
{
  "pkg": {
    "scripts": ["src/**/*.js"],
    "assets": [
      "web/**/*"
    ]
  }
}
PKGEOF

npx @yao-pkg/pkg src/studio.js \
    --config pkg.config.json \
    --targets node22-macos-arm64 \
    --output "$OUT_DIR/$BINARY_NAME" \
    --compress GZip

rm -f "$PROJECT_DIR/pkg.config.json"

echo "✓  Binary compiled: $OUT_DIR/$BINARY_NAME"

chmod +x "$OUT_DIR/$BINARY_NAME"
echo "✓  Binary ready (arm64 — runs on all Apple Silicon and Intel Macs via Rosetta 2)"

# ── 4. Assemble .app bundle ───────────────────────────────────────────────────
echo ""
echo "📦  Assembling .app bundle..."

mkdir -p "$APP_DIR/Contents/MacOS"
mkdir -p "$APP_DIR/Contents/Resources"

# Copy binary
cp "$OUT_DIR/$BINARY_NAME" "$APP_DIR/Contents/MacOS/$BINARY_NAME"
chmod +x "$APP_DIR/Contents/MacOS/$BINARY_NAME"

# Write launcher shell script — macOS needs a real executable as CFBundleExecutable.
# A pkg binary has no GUI event loop so macOS kills it on double-click.
# This launcher script keeps the process alive and satisfies macOS.
cat > "$APP_DIR/Contents/MacOS/launcher" << 'EOF'
#!/bin/bash
# miniMall Studio launcher
# Starts the server binary and keeps the process alive so macOS is happy.
DIR="$(cd "$(dirname "$0")" && pwd)"
exec "$DIR/minimerch-studio"
EOF
chmod +x "$APP_DIR/Contents/MacOS/launcher"

# Copy metadata
cp "$SCRIPT_DIR/Info.plist" "$APP_DIR/Contents/Info.plist"
plutil -replace CFBundleShortVersionString -string "$VERSION" "$APP_DIR/Contents/Info.plist"
plutil -replace CFBundleVersion -string "$VERSION" "$APP_DIR/Contents/Info.plist"
cp "$SCRIPT_DIR/icon.icns"  "$APP_DIR/Contents/Resources/icon.icns"

# PkgInfo file
echo -n "APPLMMST" > "$APP_DIR/Contents/PkgInfo"

# Clean up loose binary
rm "$OUT_DIR/$BINARY_NAME"

echo "✓  .app bundle created: $APP_DIR"

# ── 5. Sign the .app ─────────────────────────────────────────────────────────
# DEFAULT: Developer ID + hardened runtime, notarized, ticket stapled to the app (family rule: every desktop
# release DMG is signed, notarized, stapled and verified). Two stages, as maxima's desktop/release-mac.sh:
# the app is stapled BEFORE it goes into the DMG, so it verifies offline too, then the DMG is notarized and
# stapled on its own. MAC_SIGN=adhoc gives the old ad-hoc build for local tries only — never release it.
# Identity: MAC_SIGN_IDENTITY, else the one "Developer ID Application" in the keychain; notarytool keychain
# profile: NOTARY_PROFILE (default minimadesk).
DMG_NAME="miniMall-Studio-$VERSION-mac.dmg"   # the name the release and the store publish
DMG_PATH="$OUT_DIR/$DMG_NAME"
xattr -cr "$APP_DIR"   # codesign refuses Finder info / resource-fork detritus, so clear it BEFORE signing
if [ "${MAC_SIGN:-}" = "adhoc" ]; then
    echo "✍️   Signing app bundle (ad-hoc, MAC_SIGN=adhoc — NOT for release)..."
    codesign --force --deep --sign - "$APP_DIR"
else
    IDENTITY="${MAC_SIGN_IDENTITY:-$(security find-identity -v -p codesigning | grep -o '"Developer ID Application: [^"]*"' | head -1 | tr -d '"')}"
    PROFILE="${NOTARY_PROFILE:-minimadesk}"
    [ -n "$IDENTITY" ] || { echo "❌  no 'Developer ID Application' identity in the keychain (MAC_SIGN=adhoc for a local, unreleasable build)"; exit 1; }
    echo "✍️   Signing with $IDENTITY (hardened runtime)..."
    # Inside out: the Node binary (with the JIT entitlements V8 needs), then the bundle, whose main
    # executable is the launcher script.
    SIGN=(codesign --force --timestamp --options runtime --entitlements "$SCRIPT_DIR/entitlements.plist" --sign "$IDENTITY")
    "${SIGN[@]}" "$APP_DIR/Contents/MacOS/$BINARY_NAME"
    "${SIGN[@]}" "$APP_DIR"
    codesign --verify --deep --strict "$APP_DIR"
    ZIP="$OUT_DIR/miniMall-Studio-$VERSION-app.zip"
    rm -f "$ZIP"; ditto -c -k --keepParent "$APP_DIR" "$ZIP"
    echo "📨  Notarizing the app (profile $PROFILE)..."
    xcrun notarytool submit "$ZIP" --keychain-profile "$PROFILE" --wait | tee "$OUT_DIR/notary-app.log"
    grep -q 'status: Accepted' "$OUT_DIR/notary-app.log" || { echo "❌  app notarization not accepted"; exit 1; }
    xcrun stapler staple "$APP_DIR"
    rm -f "$ZIP" "$OUT_DIR/notary-app.log"
fi
echo "✓  App signed: $APP_DIR"

# ── 6. Create the .dmg from the signed (and stapled) app ─────────────────────
echo ""
echo "💿  Creating .dmg..."
TMP_DMG_DIR="$OUT_DIR/dmg_staging"
rm -rf "$TMP_DMG_DIR"; mkdir -p "$TMP_DMG_DIR"
ditto "$APP_DIR" "$TMP_DMG_DIR/$APP_NAME.app"   # ditto keeps the signature and the stapled ticket intact
ln -s /Applications "$TMP_DMG_DIR/Applications"   # drag-install target
hdiutil create -volname "miniMall Studio" -srcfolder "$TMP_DMG_DIR" -ov -format UDZO "$DMG_PATH"
rm -rf "$TMP_DMG_DIR"

# ── 7. Sign, notarize, staple and verify the .dmg ────────────────────────────
if [ "${MAC_SIGN:-}" != "adhoc" ]; then
    codesign --force --timestamp --sign "$IDENTITY" "$DMG_PATH"
    codesign --verify --strict "$DMG_PATH"
    echo "📨  Notarizing the dmg (profile $PROFILE)..."
    xcrun notarytool submit "$DMG_PATH" --keychain-profile "$PROFILE" --wait | tee "$OUT_DIR/notary-dmg.log"
    grep -q 'status: Accepted' "$OUT_DIR/notary-dmg.log" || { echo "❌  dmg notarization not accepted"; exit 1; }
    rm -f "$OUT_DIR/notary-dmg.log"
    xcrun stapler staple "$DMG_PATH"
    bash "$SCRIPT_DIR/verify-mac.sh" "$DMG_PATH"
fi
echo "✓  DMG created: $DMG_PATH"

# ── 8. Summary ────────────────────────────────────────────────────────────────
echo ""
echo "╔═══════════════════════════════════════════════════════════╗"
echo "║               ✅ Build Complete!                          ║"
echo "╠═══════════════════════════════════════════════════════════╣"
printf "║  📦 App:  %-48s║\n" "$APP_NAME.app"
printf "║  💿 DMG:  %-48s║\n" "$DMG_NAME"
printf "║  📁 In:   %-48s║\n" "release/"
echo "╠═══════════════════════════════════════════════════════════╣"
echo "║  To install:                                              ║"
echo "║    Open release/$DMG_NAME            ║"
echo "║    Drag miniMall Studio to Applications                  ║"
echo "║                                                           ║"
echo "╚═══════════════════════════════════════════════════════════╝"
echo ""
