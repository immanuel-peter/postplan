# Passkey auth (dashboard gate)

One passkey identity guards the dashboard. No email, password, or signup. Drafts and Assets stay public. Only the apex dashboard is locked.

## Sub-features

- First-run setup: `/setup` with `ADMIN_SETUP_SECRET` → enroll page (`#device`, `#enroll`) → `/`
- Recovery: `/setup` in "Recover access" mode with `ADMIN_RECOVERY_SECRET`. Wipes all passkeys and sessions, single use per secret. Once spent, `/setup` redirects to `/unlock`.
- Unlock: `/unlock` (`h1.unlock-title` "Welcome!") → `#unlock` ("Unlock with passkey") → discoverable WebAuthn assertion (no `allowCredentials`) → redirect to `next` or `/`; failure shows `#unlock-error` and relabels the button "Try again"
- Device handoff: from `/settings/security`, `form[action="/settings/security/handoff"]` (`#handoff-device`, "Sign in another device") renders `#handoff-panel` once with an inline SVG QR code, live 3-minute countdown, and copyable `/unlock/handoff/{token}` URL. Opening that URL in another browser (`GET` does not consume it, sends `Referrer-Policy: same-origin`) shows `#handoff-unlock` ("Unlock this browser"); submitting `POST /unlock/handoff/{token}` consumes the token once, creates a session, and redirects to `/`. Reusing or letting it expire returns 410 ("Link expired"). "Sign out everywhere" invalidates pending handoff links too.
- Recovery link on the unlock page (`a[href="/setup"]`, "Use your recovery secret") whenever `ADMIN_RECOVERY_SECRET` is set, even after it is spent (then `/setup` just redirects to `/unlock`)
- Lock: nav `form[action="/lock"] button` (`title="Lock"`; icon-only at `max-width: 480px`) → back to `/unlock`
- Security tab `/settings/security`:
  - **Passkeys** (`h3#passkeys-title`): add with `button#add-passkey` (register_add flow with unique `userID` and labeled `userName`, errors in `#passkey-error`); remove with `form[action="/settings/security/passkeys/{id}/delete"]`, button `aria-label="Remove <name>"`, shown only while more than one passkey is enrolled
  - **Sessions** (`h3#sessions-title`): sign in another device with `form[action="/settings/security/handoff"]` (`#handoff-device`); revoke one with `form[action="/settings/security/sessions/{id}/revoke"]`, button `aria-label="Revoke <label>"` (not rendered for the current session; use Lock for that); revoke all with `form[action="/settings/security/sessions/revoke-all"]` ("Sign out everywhere")
- Guarding: without a session, GETs redirect (302) to `/unlock?next=…` (to `/setup` while setup is open) and mutations get 403 `locked`. With a session, mutations need exact `Origin` and `_csrf` (403 `bad origin` / `bad csrf`).

## How to get to it (user POV)

Visit `http://postplan.localhost:3005/` with no session → unlock gate → Touch ID.

## Driving it with Playwright

The virtual authenticator from SKILL.md stands in for Touch ID. Unlock and lock without touching enrollments:

1. `browser_navigate` `/keys` (logged out) → screenshot `50-gate.png`. URL is `/unlock?next=%2Fkeys`.
2. Restore the agent passkey, click `#unlock` → lands on `/keys` (proves `next`). Screenshot `51-unlocked.png`.
3. Click the lock button → `/unlock`. Screenshot `52-locked.png`.
4. Guard checks from curl, logged out: `$S/req.sh "$RUN" 53-guard GET /` → 302 to `/unlock?next=%2F`; `$S/req.sh "$RUN" 54-bad-origin POST /lock -H 'Origin: http://evil.localhost:3005'` → 403 `locked` (the session gate; `bad origin` needs a live session cookie, so prove it with an integration test, not curl).
5. `/settings/security` flows (add/remove passkey, revoke one or all sessions) change real enrollment state. Drive them only when the diff touches them. Removing the agent passkey, or revoking every session, means re-enrolling through recovery afterwards (SKILL.md), so do it last and refresh `.verify/auth/passkey.json`. To test add/remove without losing access, add a second virtual credential named `verify-postplan agent 2` and remove that one.

Setup and recovery themselves are exercised by SKILL.md's enrollment steps, under the same rules: setup when it's open, recovery when every enrolled passkey is an agent's, and ask first when a human's passkey is enrolled. A fresh-DB setup test needs `docker compose down -v`, which wipes all local data and the agent passkey. Ask the user before doing that.

## Gotchas

- An agent passkey restore bumps the sign count to wall-clock seconds, because the server rejects non-increasing counters. A raw re-import of an old export fails unlock.
- `/setup` POST is rate-limited. Repeated wrong secrets lock it out for a while.
- `postplan.localhost` is the WebAuthn RP ID. GETs on `localhost:3005` and `127.0.0.1:3005` redirect to the same path on `http://postplan.localhost:3005`.
