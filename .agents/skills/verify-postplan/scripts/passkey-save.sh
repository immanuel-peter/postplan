#!/usr/bin/env bash
# Usage: passkey-save.sh [local|preview]
# Writes .verify/auth/save-passkey.js: reads the virtual authenticator's credentials and posts them
# to a one-shot 127.0.0.1 receiver that writes the target passkey file (mode 600).
#   local   (default): $REPO/.verify/auth/passkey.json
#   preview          : ${POSTPLAN_PREVIEW_PASSKEY:-$HOME/.config/postplan/preview-passkey.json}
set -euo pipefail
source "$(dirname "$0")/common.sh"
TARGET="${1:-local}"
case "$TARGET" in
  local)
    SAVED="$REPO/.verify/auth/passkey.json"
    ;;
  preview)
    SAVED="${POSTPLAN_PREVIEW_PASSKEY:-$HOME/.config/postplan/preview-passkey.json}"
    ;;
  *)
    echo "Usage: passkey-save.sh [local|preview]" >&2
    exit 1
    ;;
esac
mkdir -p "$REPO/.verify/auth"
mkdir -p "$(dirname "$SAVED")"
[ "$TARGET" = "preview" ] && chmod 700 "$(dirname "$SAVED")" 2>/dev/null || true
P="$(oneshot receive "$SAVED")"
cat > "$REPO/.verify/auth/save-passkey.js" <<JS
async (page) => {
  if (!page._ppAuth) throw new Error('no virtual authenticator on this page; run attach-authenticator.js first');
  const { cdp, authenticatorId } = page._ppAuth;
  const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
  await page.request.post('http://127.0.0.1:$P/', { data: JSON.stringify(credentials) });
  return { saved: credentials.length, target: '$TARGET' };
}
JS
echo ".verify/auth/save-passkey.js (run within 60s)"
