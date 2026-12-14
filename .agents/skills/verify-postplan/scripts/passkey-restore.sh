#!/usr/bin/env bash
# Usage: passkey-restore.sh [local|preview]
# Writes .verify/auth/restore-passkey.js: fetches the saved passkey file from a one-shot
# 127.0.0.1 server and adds its credentials to a virtual authenticator on the current page.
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
    echo "Usage: passkey-restore.sh [local|preview]" >&2
    exit 1
    ;;
esac
[ -f "$SAVED" ] || { echo "no $SAVED; enroll first (SKILL.md, Dashboard)" >&2; exit 1; }
mkdir -p "$REPO/.verify/auth"
P="$(oneshot serve-file "$SAVED")"
cat > "$REPO/.verify/auth/restore-passkey.js" <<JS
async (page) => {
  const credentials = await (await page.request.get('http://127.0.0.1:$P/')).json();
  if (!page._ppAuth) {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true,
        hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
    });
    page._ppAuth = { cdp, authenticatorId };
  }
  const { cdp, authenticatorId } = page._ppAuth;
  for (const credential of credentials) {
    // The server rejects non-increasing sign counts; wall-clock seconds always move forward.
    credential.signCount = Math.max(credential.signCount, Math.floor(Date.now() / 1000));
    await cdp.send('WebAuthn.addCredential', { authenticatorId, credential });
  }
  return { authenticatorId, restored: credentials.length, target: '$TARGET' };
}
JS
echo ".verify/auth/restore-passkey.js (run within 60s)"
