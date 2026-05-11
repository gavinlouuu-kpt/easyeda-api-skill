#!/usr/bin/env bash
# EasyEDA AI Gateway — Native Messaging Host setup (macOS / Linux)
#
# Usage:
#   bash setup.sh <chrome-extension-id>
#
# This script:
#   1. Resolves the absolute path to wrapper.mjs
#   2. Creates the NMH manifest JSON
#   3. Registers it at the OS-specific Chrome NMH path
#   4. Makes wrapper.mjs executable

set -euo pipefail

EXT_ID="${1:-}"
if [[ -z "$EXT_ID" ]]; then
  echo "Usage: bash setup.sh <chrome-extension-id>"
  echo ""
  echo "Find your extension ID in chrome://extensions (enable Developer mode)."
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")"; pwd)"
WRAPPER="$SCRIPT_DIR/wrapper.mjs"

if [[ ! -f "$WRAPPER" ]]; then
  echo "ERROR: wrapper.mjs not found at $WRAPPER"
  exit 1
fi

# Detect node path
NODE_BIN="$(command -v node || true)"
if [[ -z "$NODE_BIN" ]]; then
  echo "ERROR: node not found. Please install Node.js 18+."
  exit 1
fi

# Make wrapper executable
chmod +x "$WRAPPER"

# Build NMH manifest
MANIFEST_JSON=$(cat <<EOF
{
  "name": "com.easyeda.ai_gateway",
  "description": "EasyEDA AI Gateway Bridge Server",
  "path": "$WRAPPER",
  "type": "stdio",
  "allowed_origins": [
    "chrome-extension://$EXT_ID/"
  ]
}
EOF
)

# Determine target directory
OS="$(uname -s)"
if [[ "$OS" == "Darwin" ]]; then
  TARGET_DIR="$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
elif [[ "$OS" == "Linux" ]]; then
  TARGET_DIR="$HOME/.config/google-chrome/NativeMessagingHosts"
else
  echo "Unsupported OS: $OS"
  exit 1
fi

mkdir -p "$TARGET_DIR"
echo "$MANIFEST_JSON" > "$TARGET_DIR/com.easyeda.ai_gateway.json"

echo ""
echo "✅ Native Messaging Host registered successfully!"
echo "   Manifest: $TARGET_DIR/com.easyeda.ai_gateway.json"
echo "   Wrapper:  $WRAPPER"
echo ""
echo "Next steps:"
echo "  1. Fully close and reopen Chrome."
echo "  2. Open the EasyEDA AI Gateway extension popup."
echo "  3. The bridge server should start automatically (green indicator)."
echo ""
