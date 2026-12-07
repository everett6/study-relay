#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Error: Safari Web Extension packaging requires macOS with Xcode installed." >&2
  echo "Run this script on a Mac with Xcode command line tools enabled:" >&2
  echo "  cd extension && ./safari/build-safari-xcode.sh" >&2
  exit 1
fi

if ! command -v xcrun >/dev/null 2>&1 || ! xcrun --find safari-web-extension-converter >/dev/null 2>&1; then
  echo "Error: 'xcrun safari-web-extension-converter' is not available." >&2
  echo "Install Xcode and select it with: sudo xcode-select -s /Applications/Xcode.app/Contents/Developer" >&2
  exit 1
fi

if [[ ! -f "$EXT_DIR/dist/safari/manifest.json" ]]; then
  echo "dist/safari/manifest.json not found; building extension targets first..."
  (cd "$EXT_DIR" && node scripts/build.mjs)
fi

cd "$EXT_DIR"
exec xcrun safari-web-extension-converter "dist/safari" \
  --app-name "Study Flow Focus" \
  --bundle-identifier "com.studyflow.focus" \
  --project-location "./safari-xcode" \
  --no-open \
  "$@"
