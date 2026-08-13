#!/usr/bin/env bash
# Build wt-tree.app — a dock icon for the always-on viewer — into ~/Applications.
#   app/build-app.sh            build + install
#   app/build-app.sh --dock     …and pin it to the Dock
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
dest="${WT_TREE_APP_DEST:-$HOME/Applications}"
app="$dest/wt-tree.app"
build="$(mktemp -d)"
trap 'rm -rf "$build"' EXIT

command -v rsvg-convert >/dev/null || { echo "need rsvg-convert (brew install librsvg)" >&2; exit 1; }
command -v swiftc >/dev/null || { echo "need swiftc (xcode-select --install)" >&2; exit 1; }

# --- icon: SVG -> iconset -> icns ---------------------------------------------
set="$build/wt-tree.iconset"; mkdir -p "$set"
for spec in 16:16x16 32:16x16@2x 32:32x32 64:32x32@2x 128:128x128 256:128x128@2x \
            256:256x256 512:256x256@2x 512:512x512 1024:512x512@2x; do
  px="${spec%%:*}"; name="${spec#*:}"
  rsvg-convert -w "$px" -h "$px" "$here/icon.svg" -o "$set/icon_$name.png"
done
iconutil -c icns "$set" -o "$build/wt-tree.icns"

# --- bundle -------------------------------------------------------------------
rm -rf "$build/wt-tree.app"
mkdir -p "$build/wt-tree.app/Contents/MacOS" "$build/wt-tree.app/Contents/Resources"
cp "$build/wt-tree.icns" "$build/wt-tree.app/Contents/Resources/"
cp "$here/Info.plist" "$build/wt-tree.app/Contents/Info.plist"

swiftc -O -sdk "$(xcrun --show-sdk-path --sdk macosx)" \
  -target "$(uname -m)-apple-macos13.0" \
  -o "$build/wt-tree.app/Contents/MacOS/wt-tree" "$here/Main.swift"

codesign --force --sign - "$build/wt-tree.app"

mkdir -p "$dest"
rm -rf "$app"
cp -R "$build/wt-tree.app" "$app"
touch "$app"                      # nudge Launch Services to re-read the icon
echo "installed $app"

# --- dock ---------------------------------------------------------------------
if [ "${1:-}" = "--dock" ]; then
  if defaults read com.apple.dock persistent-apps 2>/dev/null | grep -q "wt-tree.app"; then
    echo "already in the Dock"
  else
    defaults write com.apple.dock persistent-apps -array-add "<dict><key>tile-data</key><dict><key>file-data</key><dict><key>_CFURLString</key><string>$app</string><key>_CFURLStringType</key><integer>0</integer></dict></dict></dict>"
    killall Dock
    echo "added to the Dock"
  fi
fi
