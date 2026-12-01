#!/usr/bin/env bash
set -euo pipefail

URL="${RELAY_URL:-https://studyflow.tail1bc539.ts.net}"

if ! curl -sf --max-time 10 "${URL}/healthz" >/dev/null 2>&1; then
  MSG="The relay at ${URL} can't be reached. Check that the Pi is on, then try again."
  echo "${MSG}" >&2
  notify-send "Study Flow" "${MSG}" 2>/dev/null || true # started from the menu there is no terminal to read
  exit 1
fi

# Open in a dedicated chromeless app window (or default browser).
for bin in google-chrome chromium chromium-browser; do
  if command -v "$bin" >/dev/null 2>&1; then
    exec "$bin" --app="${URL}" --enable-unsafe-webgpu --enable-features=Vulkan,WebGPU --ignore-gpu-blocklist
  fi
done

PW_CHROME="$(find "${HOME}/.cache/ms-playwright" -maxdepth 3 -name chrome -type f 2>/dev/null | head -n 1 || true)"
if [[ -n "${PW_CHROME}" ]]; then
  PROFILE_DIR="${HOME}/.config/study-relay-chrome"
  mkdir -p "${PROFILE_DIR}"
  exec "${PW_CHROME}" --ozone-platform=x11 --user-data-dir="${PROFILE_DIR}" \
    --app="${URL}" --enable-unsafe-webgpu --enable-features=Vulkan,WebGPU --ignore-gpu-blocklist
fi

exec xdg-open "${URL}"
