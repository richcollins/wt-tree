#!/usr/bin/env bash
# Install (or remove) the always-on wt-tree LaunchAgent.
#
#   bash launchd/install.sh              install and start
#   bash launchd/install.sh --uninstall  stop and remove
#
# Templates the absolute paths into the plist, boots out any prior copy of the
# label, then bootstraps it into the GUI domain so it starts at login and is
# restarted if it dies.
set -euo pipefail

LABEL=com.richcollins.wt-tree
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEMPLATE="$REPO/launchd/$LABEL.plist"
TARGET="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/wt-tree.log"
DOMAIN="gui/$(id -u)"

# bootout is noisy and non-zero when nothing is loaded; that is not an error here.
unload() { launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true; }

if [[ "${1:-}" == "--uninstall" ]]; then
  unload
  rm -f "$TARGET"
  echo "removed $LABEL"
  exit 0
fi

NODE="$(command -v node || true)"
[[ -x "$NODE" ]] || { echo "no node on PATH" >&2; exit 1; }
# A Homebrew symlink resolves fine, but launchd gets the real path so an
# upgrade of the symlink target can't leave the agent pointing at nothing.
NODE="$(readlink -f "$NODE" 2>/dev/null || echo "$NODE")"

mkdir -p "$(dirname "$TARGET")" "$(dirname "$LOG")"
sed -e "s|@NODE@|$NODE|g" \
    -e "s|@SCRIPT@|$REPO/bin/wt-tree.mjs|g" \
    -e "s|@LOG@|$LOG|g" \
    "$TEMPLATE" > "$TARGET"
plutil -lint "$TARGET" >/dev/null

unload
launchctl bootstrap "$DOMAIN" "$TARGET"
launchctl kickstart -k "$DOMAIN/$LABEL"

PORT="$(node -e 'try{process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.env.HOME+"/.config/wt-tree/config.json","utf8")).port??10450))}catch{process.stdout.write("10450")}')"
for _ in $(seq 1 20); do
  # Quiet: the first tries are expected to fail while the agent comes up.
  if curl -fs -o /dev/null "http://127.0.0.1:$PORT/" 2>/dev/null; then
    echo "$LABEL running → http://localhost:$PORT"
    exit 0
  fi
  sleep 0.5
done

echo "installed, but nothing answered on :$PORT after 10s — check $LOG" >&2
exit 1
