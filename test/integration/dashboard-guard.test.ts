import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import { adminSessions, adminSetup } from "../../src/db/schema.js";
import { hashToken } from "../../src/lib/tokens.js";
import { authenticateSession, createSession } from "../../src/services/admin.js";
import { apiHost, draftHost, multipart, skipWithoutDb, startTestApp, type TestApp } from "../helpers/app.js";

// relyingParty() treats a non-.localhost base domain in a non-development env as production,
// so the session cookie uses the __Host- prefix and the only allowed origin is https://apex.
const ORIGIN = "https://postplan.test";
const COOKIE = "__Host-postplan_session";

describe("dashboard guard", { skip: skipWithoutDb }, () => {
  let t: TestApp;

  before(async () => {
    t = await startTestApp();
  });
  after(async () => {
    await t?.close();
  });

  async function session() {
    const { token } = await createSession({ db: t.db, pepper: t.config.tokenPepper, userAgent: "test" });
    const record = await authenticateSession({ db: t.db, pepper: t.config.tokenPepper, token });
    assert.ok(record);
    return {
      cookie: `${COOKIE}=${token}`,
      csrf: hashToken(`csrf:${record.id}`, t.config.tokenPepper),
    };
  }

  it("sends a fresh install to /setup, then to /unlock once setup is closed", async () => {
    const fresh = await t.app.inject({ method: "GET", url: "/", headers: apiHost() });
    assert.equal(fresh.statusCode, 302);
    assert.equal(fresh.headers.location, "/setup");
    assert.equal(fresh.headers["cache-control"], "no-store");

    // The row a completed passkey enrollment leaves behind.
    await t.db.insert(adminSetup).values({ id: "singleton", closedAt: new Date() });

    const locked = await t.app.inject({ method: "GET", url: "/keys?x=1", headers: apiHost() });
    assert.equal(locked.statusCode, 302);
    assert.equal(locked.headers.location, `/unlock?next=${encodeURIComponent("/keys?x=1")}`);
  });

  it("refuses writes without a session", async () => {
    const res = await t.app.inject({
      method: "POST",
      url: "/drafts/whatever/delete",
      headers: { ...apiHost(), origin: ORIGIN },
      payload: { _csrf: "x" },
    });
    assert.equal(res.statusCode, 403);
    assert.equal(res.body, "locked");
  });

  it("ignores forged or unknown session cookies", async () => {
    const res = await t.app.inject({
      method: "GET",
      url: "/keys",
      headers: { ...apiHost(), cookie: `${COOKIE}=forged` },
    });
    assert.equal(res.statusCode, 302);
  });

  it("redirects loopback reads to the canonical origin", async () => {
    const res = await t.app.inject({ method: "GET", url: "/keys", headers: { host: "localhost:3000" } });
    assert.equal(res.statusCode, 302);
    assert.equal(res.headers.location, `${ORIGIN}/keys`);
  });

  it("lets a session read the dashboard", async () => {
    const { cookie } = await session();
    const res = await t.app.inject({ method: "GET", url: "/", headers: { ...apiHost(), cookie } });
    assert.equal(res.statusCode, 200, res.body);
    assert.match(String(res.headers["content-type"]), /text\/html/);
  });

  it("requires a same-origin Origin or Referer on writes", async () => {
    const { cookie, csrf } = await session();
    const base = { method: "POST" as const, url: "/drafts/missing/delete", payload: { _csrf: csrf } };

    const noOrigin = await t.app.inject({ ...base, headers: { ...apiHost(), cookie } });
    assert.equal(noOrigin.statusCode, 403);
    assert.equal(noOrigin.body, "bad origin");

    const crossOrigin = await t.app.inject({ ...base, headers: { ...apiHost(), cookie, origin: "https://evil.test" } });
    assert.equal(crossOrigin.body, "bad origin");

    const viaReferer = await t.app.inject({
      ...base,
      headers: { ...apiHost(), cookie, referer: `${ORIGIN}/drafts/missing` },
    });
    assert.equal(viaReferer.statusCode, 404, "passes the guard and reaches the handler");
  });

  it("requires a matching CSRF token on form writes", async () => {
    const { cookie, csrf } = await session();
    const headers = { ...apiHost(), cookie, origin: ORIGIN };

    const missing = await t.app.inject({ method: "POST", url: "/drafts/missing/delete", headers, payload: {} });
    assert.equal(missing.statusCode, 403);
    assert.equal(missing.body, "bad csrf");

    const wrong = await t.app.inject({
      method: "POST",
      url: "/drafts/missing/delete",
      headers,
      payload: { _csrf: "a".repeat(csrf.length) },
    });
    assert.equal(wrong.body, "bad csrf");

    const other = await session();
    const crossSession = await t.app.inject({
      method: "POST",
      url: "/drafts/missing/delete",
      headers,
      payload: { _csrf: other.csrf },
    });
    assert.equal(crossSession.body, "bad csrf", "a CSRF token is bound to its own session");

    const ok = await t.app.inject({
      method: "POST",
      url: "/drafts/missing/delete",
      headers,
      payload: { _csrf: csrf },
    });
    assert.equal(ok.statusCode, 404);
  });

  it("does not let a multipart content type skip CSRF on non-multipart routes", async () => {
    const { cookie } = await session();
    const form = multipart([{ name: "title", value: "pwned" }]);
    const res = await t.app.inject({
      method: "POST",
      url: "/drafts/missing/delete",
      headers: { ...apiHost(), cookie, origin: ORIGIN, ...form.headers },
      payload: form.payload,
    });
    assert.equal(res.statusCode, 403);
    assert.equal(res.body, "bad csrf");
  });
  it("serves the PWA manifest, service worker, and icons without a session, on the dashboard host only", async () => {
    const manifest = await t.app.inject({ method: "GET", url: "/manifest.webmanifest", headers: apiHost() });
    assert.equal(manifest.statusCode, 200);
    assert.match(manifest.headers["content-type"] ?? "", /^application\/manifest\+json/);
    const body = manifest.json() as { start_url: string; display: string; icons: { src: string; sizes: string }[] };
    assert.equal(body.start_url, "/");
    assert.equal(body.display, "standalone");
    for (const icon of body.icons) {
      const res = await t.app.inject({ method: "GET", url: icon.src, headers: apiHost() });
      assert.equal(res.statusCode, 200, icon.src);
      assert.equal(res.headers["content-type"], "image/png");
    }

    const sw = await t.app.inject({ method: "GET", url: "/sw.js", headers: apiHost() });
    assert.equal(sw.statusCode, 200);
    assert.match(sw.headers["content-type"] ?? "", /^text\/javascript/);
    assert.equal(sw.headers["cache-control"], "no-cache");
    assert.match(sw.body, /const VERSION = "[0-9a-f]{12}"/);

    const offline = await t.app.inject({ method: "GET", url: "/static/offline.html", headers: apiHost() });
    assert.equal(offline.statusCode, 200);

    for (const url of ["/manifest.webmanifest", "/sw.js"]) {
      const res = await t.app.inject({ method: "GET", url, headers: draftHost("some-draft") });
      assert.equal(res.statusCode, 404, url);
    }
  });

  it("serves static files without looking up the session, while pages still require one", async () => {
    const { cookie } = await session();
    const stale = new Date(0);
    await t.db.update(adminSessions).set({ lastSeenAt: stale });
    const lastSeen = async () => (await t.db.select({ lastSeenAt: adminSessions.lastSeenAt }).from(adminSessions)).map((row) => row.lastSeenAt?.getTime());

    const css = await t.app.inject({ method: "GET", url: "/static/app.css", headers: { ...apiHost(), cookie } });
    assert.equal(css.statusCode, 200);
    assert.deepEqual(new Set(await lastSeen()), new Set([0]));

    const page = await t.app.inject({ method: "GET", url: "/", headers: { ...apiHost(), cookie } });
    assert.equal(page.statusCode, 200);
    assert.ok((await lastSeen()).some((time) => time !== 0));

    const locked = await t.app.inject({ method: "GET", url: "/", headers: apiHost() });
    assert.equal(locked.statusCode, 302);
    assert.equal(locked.headers["cache-control"], "no-store");
  });

  it("links every static file at a versioned URL served as immutable", async () => {
    const { cookie } = await session();
    const urls = new Set<string>();
    for (const url of ["/", "/assets", "/settings/security"]) {
      const res = await t.app.inject({ method: "GET", url, headers: { ...apiHost(), cookie } });
      assert.equal(res.statusCode, 200, url);
      for (const match of res.body.matchAll(/(?:href|src)="(\/static\/[^"]+)"/g)) {
        urls.add(match[1] ?? "");
      }
    }
    const manifest = await t.app.inject({ method: "GET", url: "/manifest.webmanifest", headers: apiHost() });
    assert.equal(manifest.headers["cache-control"], "public, max-age=60, must-revalidate");
    for (const icon of manifest.json<{ icons: { src: string }[] }>().icons) {
      urls.add(icon.src);
    }
    for (const name of ["app.css", "favicon.svg", "favicon.ico", "apple-touch-icon.png", "localtime.js", "table-search.js", "webauthn.js", "icon-192.png"]) {
      assert.ok([...urls].some((url) => url.startsWith(`/static/${name}?v=`)), name);
    }
    for (const url of urls) {
      assert.match(url, /\?v=[0-9a-f]{12}$/, url);
      const res = await t.app.inject({ method: "GET", url, headers: apiHost() });
      assert.equal(res.statusCode, 200, url);
      assert.equal(res.headers["cache-control"], "public, max-age=31536000, immutable", url);
    }

    const unversioned = await t.app.inject({ method: "GET", url: "/static/app.css?v=stale", headers: apiHost() });
    assert.equal(unversioned.headers["cache-control"], "public, max-age=60, must-revalidate");
    const rootFavicon = await t.app.inject({ method: "GET", url: "/favicon.ico", headers: apiHost() });
    assert.equal(rootFavicon.headers["cache-control"], "public, max-age=60, must-revalidate");
  });
});
