import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import { adminChallenges, adminSetup } from "../../src/db/schema.js";
import { hashToken } from "../../src/lib/tokens.js";
import {
  addCredential,
  authenticateSession,
  createSession,
  markCredentialUsed,
} from "../../src/services/admin.js";
import { apiHost, skipWithoutDb, startTestApp, type TestApp } from "../helpers/app.js";

// See dashboard-guard.test.ts: a non-.localhost base domain outside development is production.
const ORIGIN = "https://postplan.test";
const COOKIE = "__Host-postplan_session";

const REMOVED_UNLOCK_COPY = [
  "Unlock Postplan",
  "This dashboard is private. Verify with a passkey to continue.",
  "Touch ID, or your device password if you prefer.",
  "Published Drafts and Assets stay public. Only the dashboard is locked.",
];

async function closeSetup(t: TestApp): Promise<void> {
  await t.db.insert(adminSetup).values({ id: "singleton", closedAt: new Date() });
}

describe("security and unlock pages", { skip: skipWithoutDb }, () => {
  let t: TestApp;

  before(async () => {
    t = await startTestApp();
    await closeSetup(t);
  });
  after(async () => {
    await t?.close();
  });

  async function session(userAgent = "test") {
    const { token } = await createSession({ db: t.db, pepper: t.config.tokenPepper, userAgent });
    const record = await authenticateSession({ db: t.db, pepper: t.config.tokenPepper, token });
    assert.ok(record);
    return {
      id: record.id,
      cookie: `${COOKIE}=${token}`,
      csrf: hashToken(`csrf:${record.id}`, t.config.tokenPepper),
    };
  }

  async function getSecurity(cookie: string) {
    const res = await t.app.inject({ method: "GET", url: "/settings/security", headers: { ...apiHost(), cookie } });
    assert.equal(res.statusCode, 200, res.body);
    return res.body;
  }

  it("greets with Welcome! and none of the removed unlock copy", async () => {
    const res = await t.app.inject({ method: "GET", url: "/unlock", headers: apiHost() });
    assert.equal(res.statusCode, 200, res.body);
    assert.match(res.body, /<h1 class="unlock-title">Welcome!<\/h1>/);
    for (const sentence of REMOVED_UNLOCK_COPY) {
      assert.ok(!res.body.includes(sentence), `still shows "${sentence}"`);
    }
    // The note only appears while the browser is waiting on the passkey prompt.
    assert.match(res.body, /<p class="note" id="unlock-note" hidden><\/p>/);
    assert.match(res.body, /Your browser is asking for verification\. Finish it there\./);
    // Without a recovery secret there is nothing to put in the footer.
    assert.doesNotMatch(res.body, /gate-foot/);
    assert.doesNotMatch(res.body, /Lost every passkey/);
  });

  it("shows one passkey without a Remove button or the lock-out warning", async () => {
    const only = await addCredential(t.db, {
      credentialId: "cred-only",
      publicKey: "pk",
      counter: 0,
      transports: ["internal", "hybrid"],
      name: "MacBook Pro",
    });
    await markCredentialUsed(t.db, only.id, 1);
    const { cookie } = await session();
    const html = await getSecurity(cookie);

    assert.match(html, /<a href="\/settings\/security" aria-current="page">/);
    assert.match(html, /<h2>Security<\/h2>/);
    assert.doesNotMatch(html, /class="lede"/);
    assert.match(html, /<p class="alert-error" id="passkey-error" hidden><\/p>/);
    assert.match(html, /<div class="cell-title">MacBook Pro<\/div>/);
    assert.doesNotMatch(html, /internal/);
    assert.doesNotMatch(html, /hybrid/);
    assert.doesNotMatch(html, />Remove</);
    assert.doesNotMatch(html, /Your only passkey cannot be removed/);
    assert.match(html, /<p class="panel-foot">Adding a passkey asks for Touch ID again first\.<\/p>/);
    assert.match(
      html,
      /<button class="btn btn-dark" type="button" id="add-passkey">\s*<svg[\s\S]*?<\/svg>\s*<span>Add a passkey<\/span>/,
    );
    // Added and last used (column, plus the phone-width row-meta copy) carry ISO stamps for localtime.js.
    assert.equal(
      html.match(/<time datetime="\d{4}-\d\d-\d\dT[^"]+Z" data-local>\d{4}-\d\d-\d\d \d\d:\d\d<\/time>/g)?.length,
      3,
    );
    assert.match(html, /<div class="row-meta">\s*Last used <time datetime="[^"]+" data-local>/);
  });

  it("offers Remove on every passkey once there are two, and says Never for an unused one", async () => {
    await addCredential(t.db, {
      credentialId: "cred-backup",
      publicKey: "pk",
      counter: 0,
      transports: ["usb"],
      name: "YubiKey",
    });
    const { cookie } = await session();
    const html = await getSecurity(cookie);

    assert.equal(
      html.match(/<button class="btn btn-sm btn-danger-soft" type="submit" aria-label="Remove [^"]+">Remove<\/button>/g)
        ?.length,
      2,
    );
    assert.match(
      html,
      /<div class="cell-title">YubiKey<\/div>\s*<div class="row-meta">\s*Never used\s*<\/div>[\s\S]*?<td class="col-time hide-xs">\s*Never\s*<\/td>/,
    );
    assert.doesNotMatch(html, /usb/);
  });

  it("only confirms passkey removal on the security page", async () => {
    const backup = await addCredential(t.db, {
      credentialId: "cred-temporary",
      publicKey: "pk",
      counter: 0,
      transports: ["internal"],
      name: "Temporary",
    });
    const { cookie, csrf } = await session();
    const removed = await t.app.inject({
      method: "POST",
      url: `/settings/security/passkeys/${backup.id}/delete`,
      headers: { ...apiHost(), cookie, origin: ORIGIN },
      payload: { _csrf: csrf },
    });
    assert.equal(removed.headers.location, "/settings/security");
    const toast = removed.cookies.find((item) => item.name === "__Host-postplan_toast");
    assert.ok(toast);
    const pending = `${cookie}; ${toast.name}=${toast.value}`;
    const drafts = await t.app.inject({ method: "GET", url: "/", headers: { ...apiHost(), cookie: pending } });
    assert.doesNotMatch(drafts.body, /class="toast"/);
    assert.equal(drafts.cookies.length, 0);
    assert.match(await getSecurity(pending), /data-message="Passkey removed\."/);
  });

  it("lists sessions without a Signed in column and with a destructive sign-out-everywhere", async () => {
    const other = await session("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Firefox/131.0");
    const current = await session();
    const html = await getSecurity(current.cookie);

    assert.doesNotMatch(html, /Signed in</);
    assert.match(
      html,
      /<th scope="col">Browser<\/th>\s*<th scope="col" class="col-time hide-xs">Expires<\/th>\s*<th scope="col" class="col-action">/,
    );
    assert.match(html, /<div class="row-meta">\s*Expires <time datetime="[^"]+" data-local>in 7 days<\/time>/);
    assert.match(
      html,
      /<form method="post" action="\/settings\/security\/sessions\/revoke-all">\s*<input type="hidden" name="_csrf" value="[^"]+" \/>\s*<button class="btn btn-danger" type="submit">\s*<svg[\s\S]*?<\/svg>\s*<span>Sign out everywhere<\/span>/,
    );
    assert.doesNotMatch(html, /class="link-button"/);
    assert.match(html, /<time datetime="\d{4}-\d\d-\d\dT[^"]+Z" data-local>in 7 days<\/time>/);
    assert.match(html, /<p class="panel-foot">Sessions last 7 days\. Locking ends this one only\.<\/p>/);

    // The current session has an empty action cell; the other one can be revoked.
    assert.match(html, /<span class="chip-dirty">This device<\/span>/);
    assert.doesNotMatch(html, new RegExp(`/settings/security/sessions/${current.id}/revoke`));
    assert.match(
      html,
      new RegExp(
        `action="/settings/security/sessions/${other.id}/revoke">\\s*<input type="hidden" name="_csrf" value="[^"]+" />\\s*` +
          `<button class="btn btn-sm btn-danger-soft" type="submit" aria-label="Revoke Firefox · macOS">Revoke</button>`,
      ),
    );

    const revoked = await t.app.inject({
      method: "POST",
      url: `/settings/security/sessions/${other.id}/revoke`,
      headers: { ...apiHost(), cookie: current.cookie, origin: ORIGIN },
      payload: { _csrf: current.csrf },
    });
    assert.equal(revoked.statusCode, 302);
    assert.equal(revoked.headers.location, "/settings/security");
    const toast = revoked.cookies.find((item) => item.name === "__Host-postplan_toast");
    assert.ok(toast);
    const after = await getSecurity(`${current.cookie}; ${toast.name}=${toast.value}`);
    assert.match(after, /data-message="Session revoked\."/);
    assert.doesNotMatch(after, new RegExp(other.id));

    const everywhere = await t.app.inject({
      method: "POST",
      url: "/settings/security/sessions/revoke-all",
      headers: { ...apiHost(), cookie: current.cookie, origin: ORIGIN },
      payload: { _csrf: current.csrf },
    });
    assert.equal(everywhere.statusCode, 302);
    assert.equal(everywhere.headers.location, "/unlock");
    const locked = await t.app.inject({ method: "GET", url: "/settings/security", headers: { ...apiHost(), cookie: current.cookie } });
    assert.equal(locked.statusCode, 302);
  });

  it("issues discoverable login options without allowCredentials and unique user handles per passkey", async () => {
    const loginOptions = await t.app.inject({
      method: "POST",
      url: "/auth/login/options",
      headers: { ...apiHost(), origin: ORIGIN },
      payload: {},
    });
    assert.equal(loginOptions.statusCode, 200, loginOptions.body);
    const loginBody = loginOptions.json<{ rpId: string; userVerification: string; allowCredentials?: unknown[] }>();
    assert.equal(loginBody.rpId, "postplan.test");
    assert.equal(loginBody.userVerification, "required");
    assert.equal(loginBody.allowCredentials?.length ?? 0, 0);

    const { cookie, csrf } = await session();
    const first = await t.app.inject({
      method: "POST",
      url: "/auth/register/options",
      headers: { ...apiHost(), cookie, origin: ORIGIN },
      payload: { _csrf: csrf, name: "Mac 3" },
    });
    assert.equal(first.statusCode, 200, first.body);
    const firstBody = first.json<{ user: { id: string; name: string }; excludeCredentials?: unknown[] }>();
    assert.equal(firstBody.user.name, "Mac 3");
    assert.equal(firstBody.excludeCredentials?.length ?? 0, 0);

    const second = await t.app.inject({
      method: "POST",
      url: "/auth/register/options",
      headers: { ...apiHost(), cookie, origin: ORIGIN },
      payload: { _csrf: csrf, name: "iPhone" },
    });
    assert.equal(second.statusCode, 200, second.body);
    const secondBody = second.json<{ user: { id: string; name: string }; excludeCredentials?: unknown[] }>();
    assert.equal(secondBody.user.name, "iPhone");
    assert.notEqual(secondBody.user.id, firstBody.user.id);
    assert.equal(secondBody.excludeCredentials?.length ?? 0, 0);
  });

  it("supports one-time device handoff links with QR codes, non-consuming GET, and single-use POST", async () => {
    const { cookie, csrf } = await session("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0");

    // Mint a handoff link from Settings › Security.
    const created = await t.app.inject({
      method: "POST",
      url: "/settings/security/handoff",
      headers: { ...apiHost(), cookie, origin: ORIGIN },
      payload: { _csrf: csrf },
    });
    assert.equal(created.statusCode, 200, created.body);
    assert.equal(created.headers["cache-control"], "no-store");
    assert.match(created.body, /id="handoff-panel"/);
    assert.match(created.body, /role="img" aria-label="QR code for one-time sign-in link"/);
    const match = /id="handoff-url">https:\/\/postplan\.test\/unlock\/handoff\/([A-Za-z0-9_-]+)<\/code>/.exec(
      created.body,
    );
    assert.ok(match?.[1], "handoff URL should be rendered in the security page");
    const token = match[1];

    // Refreshing /settings/security does not replay the one-time handoff panel.
    const reloaded = await getSecurity(cookie);
    assert.doesNotMatch(reloaded, /id="handoff-panel"/);

    // An already-signed-in browser visiting the link redirects to / without consuming the token.
    const alreadySignedIn = await t.app.inject({
      method: "GET",
      url: `/unlock/handoff/${token}`,
      headers: { ...apiHost(), cookie },
    });
    assert.equal(alreadySignedIn.statusCode, 302);
    assert.equal(alreadySignedIn.headers.location, "/");
    assert.equal(alreadySignedIn.headers["referrer-policy"], "same-origin");

    // Repeated GETs on a signed-out browser do not consume the token (safe against link previews).
    for (let i = 0; i < 2; i += 1) {
      const preview = await t.app.inject({
        method: "GET",
        url: `/unlock/handoff/${token}`,
        headers: apiHost(),
      });
      assert.equal(preview.statusCode, 200, preview.body);
      assert.equal(preview.headers["cache-control"], "no-store");
      assert.equal(preview.headers["referrer-policy"], "same-origin");
      assert.match(preview.body, /<meta name="referrer" content="same-origin" \/>/);
      assert.match(preview.body, /id="handoff-unlock"/);
    }

    // Cross-origin POST is rejected and leaves the token intact.
    const badOrigin = await t.app.inject({
      method: "POST",
      url: `/unlock/handoff/${token}`,
      headers: { ...apiHost(), origin: "https://evil.test" },
    });
    assert.equal(badOrigin.statusCode, 403);
    assert.equal(badOrigin.body, "bad origin");

    // Valid same-origin POST consumes the token and issues a session cookie.
    const unlocked = await t.app.inject({
      method: "POST",
      url: `/unlock/handoff/${token}`,
      headers: {
        ...apiHost(),
        origin: ORIGIN,
        "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1",
      },
    });
    assert.equal(unlocked.statusCode, 302);
    assert.equal(unlocked.headers.location, "/");
    assert.equal(unlocked.headers["referrer-policy"], "same-origin");
    const newSessionCookie = unlocked.cookies.find((item) => item.name === COOKIE);
    assert.ok(newSessionCookie?.value);

    // The new session can read the dashboard and appears as a distinct device in Sessions.
    const securityOnNewDevice = await getSecurity(`${COOKIE}=${newSessionCookie.value}`);
    assert.match(securityOnNewDevice, /Safari · iOS/);

    // Replaying GET or POST on the consumed token returns 410.
    const replayGet = await t.app.inject({ method: "GET", url: `/unlock/handoff/${token}`, headers: apiHost() });
    assert.equal(replayGet.statusCode, 410);
    assert.match(replayGet.body, /Link expired/);

    const replayPost = await t.app.inject({
      method: "POST",
      url: `/unlock/handoff/${token}`,
      headers: { ...apiHost(), origin: ORIGIN },
    });
    assert.equal(replayPost.statusCode, 410);
  });

  it("rejects expired handoff links and invalidates pending ones on sign-out-everywhere", async () => {
    const { cookie, csrf } = await session();

    const first = await t.app.inject({
      method: "POST",
      url: "/settings/security/handoff",
      headers: { ...apiHost(), cookie, origin: ORIGIN },
      payload: { _csrf: csrf },
    });
    const firstToken = /\/unlock\/handoff\/([A-Za-z0-9_-]+)/.exec(first.body)?.[1];
    assert.ok(firstToken);

    // Backdate expiry in DB and confirm GET + POST both return 410.
    const firstHash = hashToken(firstToken, t.config.tokenPepper);
    await t.db
      .update(adminChallenges)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(adminChallenges.id, firstHash));
    assert.equal(
      (await t.app.inject({ method: "GET", url: `/unlock/handoff/${firstToken}`, headers: apiHost() })).statusCode,
      410,
    );
    assert.equal(
      (
        await t.app.inject({
          method: "POST",
          url: `/unlock/handoff/${firstToken}`,
          headers: { ...apiHost(), origin: ORIGIN },
        })
      ).statusCode,
      410,
    );

    // Mint a second handoff link, then sign out everywhere — pending handoff must be invalidated.
    const second = await t.app.inject({
      method: "POST",
      url: "/settings/security/handoff",
      headers: { ...apiHost(), cookie, origin: ORIGIN },
      payload: { _csrf: csrf },
    });
    const secondToken = /\/unlock\/handoff\/([A-Za-z0-9_-]+)/.exec(second.body)?.[1];
    assert.ok(secondToken);

    const revokedAll = await t.app.inject({
      method: "POST",
      url: "/settings/security/sessions/revoke-all",
      headers: { ...apiHost(), cookie, origin: ORIGIN },
      payload: { _csrf: csrf },
    });
    assert.equal(revokedAll.statusCode, 302);
    assert.equal(
      (await t.app.inject({ method: "GET", url: `/unlock/handoff/${secondToken}`, headers: apiHost() })).statusCode,
      410,
    );
  });
});

describe("unlock page with a recovery secret", { skip: skipWithoutDb }, () => {
  let t: TestApp;

  before(async () => {
    t = await startTestApp({ adminRecoverySecret: "test-recovery-secret" });
    await closeSetup(t);
  });
  after(async () => {
    await t?.close();
  });

  it("keeps only the recovery footer", async () => {
    const res = await t.app.inject({ method: "GET", url: "/unlock", headers: apiHost() });
    assert.equal(res.statusCode, 200, res.body);
    assert.match(res.body, /Welcome!/);
    assert.match(
      res.body,
      /<div class="gate-foot">\s*<p class="note">Lost every passkey\? <a href="\/setup">Use your recovery secret<\/a> to enroll a replacement\.<\/p>\s*<\/div>/,
    );
    for (const sentence of REMOVED_UNLOCK_COPY) {
      assert.ok(!res.body.includes(sentence), `still shows "${sentence}"`);
    }
  });
});
