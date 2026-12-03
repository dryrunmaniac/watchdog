#!/usr/bin/env bash
# Build a shareable zip: dist/Watchdog-v<version>.zip + .sha256
#
# Files sit at the zip root (no wrapper folder). Mac Archive Utility and
# Windows "Extract All" both create one folder named after the zip, so
# manifest.json ends up exactly one level down — what "Load unpacked" needs.
set -euo pipefail

cd "$(dirname "$0")"

VERSION=$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' manifest.json | head -1)
[ -n "$VERSION" ] || { echo "Could not read version from manifest.json" >&2; exit 1; }

NAME="Watchdog-v${VERSION}"
OUT_DIR="dist"
ZIP="${OUT_DIR}/${NAME}.zip"

mkdir -p "$OUT_DIR"
if [ -e "$ZIP" ]; then
  echo "$ZIP already exists. Bump \"version\" in manifest.json, or delete the old zip." >&2
  exit 1
fi

if command -v python3 >/dev/null; then
  python3 -c 'import json,sys; json.load(open("manifest.json"))' \
    || { echo "manifest.json is not valid JSON" >&2; exit 1; }
fi

zip -qr -X "$ZIP" . \
  -x 'docs/*' 'dist/*' 'outputs/*' 'package.sh' '.*' '*/.*' '*.DS_Store' '__MACOSX/*' '*.orig' '*.rej' '*.bak'

# Verify: unzip to a temp dir and check the files Chrome needs are at the root.
CHECK=$(mktemp -d)
trap 'rm -rf "$CHECK"' EXIT
unzip -q "$ZIP" -d "$CHECK"
REQUIRED=(
  manifest.json THIRD_PARTY_NOTICES.txt background.js inject.js content.js
  popup.html popup.js popup.css viewer.html viewer.js viewer.css
  lib/capture.js lib/har.js lib/settings.js lib/domain.js lib/redact.js lib/history.js lib/sites.js
  lib/crypto.js lib/keys.js lib/headers.js lib/ui.js
  lib/vendor/fflate.js lib/vendor/rrweb-record.min.js
  lib/vendor/rrweb-player.js lib/vendor/rrweb-player.css
  icons/icon16.png icons/icon32.png icons/icon48.png icons/icon128.png
)
for f in "${REQUIRED[@]}"; do
  [ -f "$CHECK/$f" ] || { echo "Missing in zip: $f" >&2; rm -f "$ZIP"; exit 1; }
done
if find "$CHECK" -name '*.orig' -o -name '*.rej' -o -name '*.bak' | grep -q .; then
  echo "backup files (*.orig, *.rej, *.bak) leaked into zip" >&2; rm -f "$ZIP"; exit 1
fi
if [ -d "$CHECK/docs" ] || [ -d "$CHECK/dist" ] || [ -d "$CHECK/outputs" ]; then
  echo "docs/, dist/ or outputs/ leaked into zip" >&2; rm -f "$ZIP"; exit 1
fi

if command -v shasum >/dev/null; then
  SUM=$(shasum -a 256 "$ZIP" | cut -d' ' -f1)
else
  SUM=$(sha256sum "$ZIP" | cut -d' ' -f1)
fi
echo "$SUM  ${NAME}.zip" > "${ZIP}.sha256"

echo "Built   $ZIP ($(du -h "$ZIP" | cut -f1 | tr -d ' '), $(unzip -Z1 "$ZIP" | wc -l | tr -d ' ') files)"
echo "SHA-256 $SUM"
