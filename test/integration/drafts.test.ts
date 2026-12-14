import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { PutObjectCommand } from "@aws-sdk/client-s3";
import sharp from "sharp";
import {
  apiHost,
  auth,
  draftHost,
  htmlDoc,
  multipart,
  skipWithoutDb,
  startTestApp,
  type TestApp,
} from "../helpers/app.js";

type DraftBody = {
  id: string;
  slug: string;
  title: string | null;
  currentVersion: number;
  publicUrl: string;
  versionUrl: string;
  contentSha256: string;
  gitRef: string | null;
  gitCommit: string | null;
};

/** The served HTML minus the block of link-preview tags injected after `<head>`. */
function withoutPreview(body: string): string {
  return body.replace(/\n(?:<meta (?:property="og:[a-z:_]+"|name="twitter:card") content="[^"]*">\n)+/, "");
}

async function eventually(check: () => boolean, message: string): Promise<void> {
  for (let i = 0; i < 50 && !check(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(check(), message);
}

function metaContent(body: string, key: string): string[] {
  const attribute = key.startsWith("twitter:") ? "name" : "property";
  return [...body.matchAll(new RegExp(`<meta ${attribute}="${key}" content="([^"]*)">`, "g"))].map((m) => m[1] ?? "");
}

describe("draft lifecycle", { skip: skipWithoutDb }, () => {
  let t: TestApp;

  before(async () => {
    t = await startTestApp();
  });
  after(async () => {
    await t?.close();
  });

  async function createDraft(html: string, fields: Record<string, string> = {}, headers: Record<string, string> = {}) {
    const form = multipart([
      { name: "html", filename: "page.html", contentType: "text/html", data: html },
      ...Object.entries(fields).map(([name, value]) => ({ name, value })),
    ]);
    return t.app.inject({
      method: "POST",
      url: "/api/v1/drafts",
      headers: { ...apiHost(), ...auth, ...form.headers, ...headers },
      payload: form.payload,
    });
  }

  function gets(): number {
    return t.s3.getCount;
  }

  async function addVersion(id: string, html: string, headers: Record<string, string>) {
    const form = multipart([{ name: "html", filename: "page.html", contentType: "text/html", data: html }]);
    return t.app.inject({
      method: "POST",
      url: `/api/v1/drafts/${id}/versions`,
      headers: { ...apiHost(), ...auth, ...form.headers, ...headers },
      payload: form.payload,
    });
  }

  it("creates, serves, versions, and pins a draft", async () => {
    const v1 = htmlDoc("<h1>v1</h1>");
    const created = await createDraft(v1, { title: "Attention", git_ref: "main", git_commit: "abc123" });
    assert.equal(created.statusCode, 201, created.body);
    const draft = created.json<DraftBody>();
    assert.equal(draft.currentVersion, 1);
    assert.equal(draft.title, "Attention");
    assert.equal(draft.gitRef, "main");
    assert.equal(draft.publicUrl, `https://${draft.slug}.postplan.test/`);
    assert.equal(draft.versionUrl, `https://${draft.slug}.postplan.test/v/1`);
    assert.ok(t.s3.has(t.config.s3Bucket, `drafts/${draft.id}/versions/1.html`));

    const latest = await t.app.inject({ method: "GET", url: "/", headers: draftHost(draft.slug) });
    assert.equal(latest.statusCode, 200);
    assert.equal(withoutPreview(latest.body), v1);
    assert.match(latest.headers["content-type"] ?? "", /^text\/html/);
    assert.match(String(latest.headers.etag), new RegExp(`^"${draft.id}-1\\.[0-9a-f]{12}"$`));
    assert.equal(latest.headers["cache-control"], "public, max-age=60, must-revalidate");
    assert.equal(latest.headers["x-frame-options"], "DENY");
    assert.match(String(latest.headers["content-security-policy"]), /default-src 'none'/);
    assert.match(String(latest.headers["content-security-policy"]), /https:\/\/assets\.postplan\.test/);

    const v2 = htmlDoc("<h1>v2</h1>");
    const bumped = await addVersion(draft.id, v2, { "if-match": '"1"' });
    assert.equal(bumped.statusCode, 201, bumped.body);
    assert.equal(bumped.json<DraftBody>().currentVersion, 2);

    const latest2 = await t.app.inject({ method: "GET", url: "/", headers: draftHost(draft.slug) });
    assert.equal(withoutPreview(latest2.body), v2);
    assert.match(String(latest2.headers.etag), new RegExp(`^"${draft.id}-2\\.[0-9a-f]{12}"$`));

    const pinned = await t.app.inject({ method: "GET", url: "/v/1", headers: draftHost(draft.slug) });
    assert.equal(pinned.statusCode, 200);
    assert.equal(withoutPreview(pinned.body), v1, "old versions stay immutable");
    assert.equal(pinned.headers["cache-control"], "public, max-age=31536000, immutable");
    assert.match(String(pinned.headers.etag), new RegExp(`^"${draft.contentSha256}\\.[0-9a-f]{12}"$`));

    const versions = await t.app.inject({
      method: "GET",
      url: `/api/v1/drafts/${draft.id}/versions`,
      headers: { ...apiHost(), ...auth },
    });
    assert.equal(versions.statusCode, 200);
    assert.deepEqual(
      versions.json<Array<{ versionNumber: number }>>().map((v) => v.versionNumber).sort(),
      [1, 2],
    );
  });

  it("answers 304 for a matching If-None-Match", async () => {
    const draft = (await createDraft(htmlDoc("cache"))).json<DraftBody>();
    const first = await t.app.inject({ method: "GET", url: "/", headers: draftHost(draft.slug) });
    const etag = String(first.headers.etag);

    const again = await t.app.inject({
      method: "GET",
      url: "/",
      headers: { ...draftHost(draft.slug), "if-none-match": etag },
    });
    assert.equal(again.statusCode, 304);
    assert.equal(again.body, "");

    const pinnedFirst = await t.app.inject({ method: "GET", url: "/v/1", headers: draftHost(draft.slug) });
    const pinnedEtag = String(pinnedFirst.headers.etag);
    const pinned = await t.app.inject({
      method: "GET",
      url: "/v/1",
      headers: { ...draftHost(draft.slug), "if-none-match": `"other", ${pinnedEtag}` },
    });
    assert.equal(pinned.statusCode, 304);
  });

  it("downloads the stored HTML as an attachment", async () => {
    const v1 = htmlDoc("<h1>dl v1</h1>");
    const draft = (await createDraft(v1, { title: "Download me" })).json<DraftBody>();
    const v2 = htmlDoc("<h1>dl v2</h1>");
    assert.equal((await addVersion(draft.id, v2, { "if-match": '"1"' })).statusCode, 201);

    const pinned = await t.app.inject({ method: "GET", url: "/v/1?download=1", headers: draftHost(draft.slug) });
    assert.equal(pinned.statusCode, 200);
    assert.equal(pinned.body, v1, "no link-preview tags injected");
    assert.equal(pinned.headers["content-disposition"], `attachment; filename="${draft.slug}-v1.html"`);
    assert.equal(pinned.headers["cache-control"], "public, max-age=31536000, immutable");

    const latest = await t.app.inject({ method: "GET", url: "/?download=1", headers: draftHost(draft.slug) });
    assert.equal(latest.body, v2);
    assert.equal(latest.headers["content-disposition"], `attachment; filename="${draft.slug}-v2.html"`);

    const viewed = await t.app.inject({ method: "GET", url: "/v/1", headers: draftHost(draft.slug) });
    assert.equal(viewed.headers["content-disposition"], undefined);
    assert.notEqual(viewed.headers.etag, pinned.headers.etag);

    const again = await t.app.inject({
      method: "GET",
      url: "/v/1?download=1",
      headers: { ...draftHost(draft.slug), "if-none-match": String(pinned.headers.etag) },
    });
    assert.equal(again.statusCode, 304);
  });

  it("renders a Draft once per ETag and serves later views from memory", async () => {
    const draft = (await createDraft(htmlDoc("<h1>render once</h1>"), { title: "Cached", description: "First" })).json<DraftBody>();
    const getsBefore = gets();
    const first = await t.app.inject({ method: "GET", url: "/", headers: draftHost(draft.slug) });
    const second = await t.app.inject({ method: "GET", url: "/", headers: draftHost(draft.slug) });
    assert.equal(first.statusCode, 200);
    assert.equal(second.statusCode, 200);
    assert.equal(gets() - getsBefore, 1, "the second view does not read S3");
    assert.ok(first.rawPayload.equals(second.rawPayload));
    for (const header of ["etag", "content-type", "cache-control", "content-security-policy", "vary", "x-frame-options", "cross-origin-opener-policy"]) {
      assert.equal(second.headers[header], first.headers[header], header);
    }

    assert.equal((await addVersion(draft.id, htmlDoc("<h1>render twice</h1>"), { "if-match": '"1"' })).statusCode, 201);
    const published = await t.app.inject({ method: "GET", url: "/", headers: draftHost(draft.slug) });
    assert.notEqual(published.headers.etag, first.headers.etag);
    assert.match(published.body, /render twice/, "a new Version is served on the very next request");

    const patched = await t.app.inject({
      method: "PATCH",
      url: `/api/v1/drafts/${draft.id}`,
      headers: { ...apiHost(), ...auth },
      payload: { title: "Retitled", description: "Second" },
    });
    assert.equal(patched.statusCode, 200, patched.body);
    const retitled = await t.app.inject({ method: "GET", url: "/", headers: draftHost(draft.slug) });
    assert.notEqual(retitled.headers.etag, published.headers.etag);
    assert.deepEqual(metaContent(retitled.body, "og:title"), ["Retitled"]);
    assert.deepEqual(metaContent(retitled.body, "og:description"), ["Second"]);

    const pinned = await t.app.inject({ method: "GET", url: "/v/1", headers: draftHost(draft.slug) });
    assert.match(pinned.body, /render once/);
    assert.deepEqual(metaContent(pinned.body, "og:title"), ["Retitled"]);

    const deleted = await t.app.inject({ method: "DELETE", url: `/api/v1/drafts/${draft.id}`, headers: { ...apiHost(), ...auth } });
    assert.ok(deleted.statusCode < 300, deleted.body);
    for (const url of ["/", "/v/1"]) {
      const gone = await t.app.inject({ method: "GET", url, headers: draftHost(draft.slug) });
      assert.equal(gone.statusCode, 410, `${url} answers 410 after it was cached`);
    }
  });

  it("serves identical HTML on two Drafts with their own link-preview URLs", async () => {
    const html = htmlDoc("<h1>twin</h1>");
    const a = (await createDraft(html)).json<DraftBody>();
    const b = (await createDraft(html)).json<DraftBody>();
    const pageA = await t.app.inject({ method: "GET", url: "/v/1", headers: draftHost(a.slug) });
    const pageB = await t.app.inject({ method: "GET", url: "/v/1", headers: draftHost(b.slug) });
    assert.deepEqual(metaContent(pageA.body, "og:url"), [`https://${a.slug}.postplan.test/v/1`]);
    assert.deepEqual(metaContent(pageB.body, "og:url"), [`https://${b.slug}.postplan.test/v/1`]);
  });

  it("reads S3 for every download instead of the rendered cache", async () => {
    const html = htmlDoc("<h1>raw</h1>");
    const draft = (await createDraft(html)).json<DraftBody>();
    await t.app.inject({ method: "GET", url: "/", headers: draftHost(draft.slug) });
    const getsBefore = gets();
    for (let i = 0; i < 2; i++) {
      const raw = await t.app.inject({ method: "GET", url: "/?download=1", headers: draftHost(draft.slug) });
      assert.equal(raw.body, html, "downloads carry no injected tags");
    }
    assert.equal(gets() - getsBefore, 2);
  });

  it("enforces optimistic concurrency on new versions", async () => {
    const draft = (await createDraft(htmlDoc("occ"))).json<DraftBody>();

    const missing = await addVersion(draft.id, htmlDoc("x"), {});
    assert.equal(missing.statusCode, 428);

    const garbage = await addVersion(draft.id, htmlDoc("x"), { "if-match": '"zero"' });
    assert.equal(garbage.statusCode, 400);

    const stale = await addVersion(draft.id, htmlDoc("x"), { "if-match": '"7"' });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json<{ currentVersion: number }>().currentVersion, 1);

    const ok = await addVersion(draft.id, htmlDoc("y"), { "if-match": '"1"' });
    assert.equal(ok.statusCode, 201);

    const replay = await addVersion(draft.id, htmlDoc("z"), { "if-match": '"1"' });
    assert.equal(replay.statusCode, 409, "a second writer on the same base version loses");
  });

  it("does not write to S3 when addVersion fails precondition", async () => {
    const draft = (await createDraft(htmlDoc("base"))).json<DraftBody>();
    const writesBeforeStale = t.s3.writes.length;

    const stale = await addVersion(draft.id, htmlDoc("stale"), { "if-match": '"99"' });
    assert.equal(stale.statusCode, 409);
    assert.equal(t.s3.writes.length, writesBeforeStale, "stale 409 must not upload an unused S3 object");
    assert.equal(t.s3.has(t.config.s3Bucket, `drafts/${draft.id}/versions/2.html`), false);
  });

  it("serializes concurrent addVersion S3 writes under the row lock", async () => {
    const draft = (await createDraft(htmlDoc("base"))).json<DraftBody>();
    const v2Key = `drafts/${draft.id}/versions/2.html`;
    const originalSend = t.s3.send.bind(t.s3);
    let v2PutCount = 0;
    let releaseSecondPut = () => {};
    const winnerDone = new Promise<void>((resolve) => {
      releaseSecondPut = resolve;
    });

    t.s3.send = async (command: unknown) => {
      if (command instanceof PutObjectCommand && command.input.Key === v2Key) {
        v2PutCount++;
        if (v2PutCount === 1) {
          await new Promise((resolve) => setTimeout(resolve, 30));
        } else {
          await Promise.race([winnerDone, new Promise((resolve) => setTimeout(resolve, 200))]);
        }
      }
      return originalSend(command);
    };

    try {
      const htmlA = htmlDoc("<h1>concurrent-a</h1>");
      const htmlB = htmlDoc("<h1>concurrent-b</h1>");
      const reqA = addVersion(draft.id, htmlA, { "if-match": '"1"' }).then((res) => {
        if (res.statusCode === 201) releaseSecondPut();
        return res;
      });
      const reqB = addVersion(draft.id, htmlB, { "if-match": '"1"' }).then((res) => {
        if (res.statusCode === 201) releaseSecondPut();
        return res;
      });
      const [resA, resB] = await Promise.all([reqA, reqB]);

      const statuses = [resA.statusCode, resB.statusCode].sort();
      assert.deepEqual(statuses, [201, 409]);

      const winner = resA.statusCode === 201 ? resA.json<DraftBody>() : resB.json<DraftBody>();
      const served = await t.app.inject({ method: "GET", url: "/v/2?download=1", headers: draftHost(draft.slug) });
      assert.equal(served.statusCode, 200);
      const servedSha = createHash("sha256").update(served.rawPayload).digest("hex");
      assert.equal(servedSha, winner.contentSha256, "S3 contents must match the committed winner");
      assert.equal(v2PutCount, 1, "only the winning writer may write versions/2.html to S3");
    } finally {
      releaseSecondPut();
      t.s3.send = originalSend;
    }
  });

  it("replays idempotent creates and rejects key reuse with a different body", async () => {
    const key = { "idempotency-key": "create-once" };
    const first = await createDraft(htmlDoc("idem"), { title: "one" }, key);
    const second = await createDraft(htmlDoc("idem"), { title: "one" }, key);
    assert.equal(first.statusCode, 201);
    assert.equal(second.statusCode, 201);
    assert.equal(second.json<DraftBody>().id, first.json<DraftBody>().id);

    const conflict = await createDraft(htmlDoc("different"), { title: "one" }, key);
    assert.equal(conflict.statusCode, 409);
  });

  it("rejects bad html and missing files", async () => {
    const invalid = await createDraft("\u0000");
    assert.equal(invalid.statusCode, 400);

    const form = multipart([{ name: "title", value: "no file" }]);
    const noFile = await t.app.inject({
      method: "POST",
      url: "/api/v1/drafts",
      headers: { ...apiHost(), ...auth, ...form.headers },
      payload: form.payload,
    });
    assert.equal(noFile.statusCode, 400);
  });

  it("patches metadata and soft-deletes", async () => {
    const draft = (await createDraft(htmlDoc("meta"), { title: "before" })).json<DraftBody>();

    const patched = await t.app.inject({
      method: "PATCH",
      url: `/api/v1/drafts/${draft.id}`,
      headers: { ...apiHost(), ...auth },
      payload: { title: "after" },
    });
    assert.equal(patched.statusCode, 200, patched.body);
    assert.equal(patched.json<DraftBody>().title, "after");

    const deleted = await t.app.inject({
      method: "DELETE",
      url: `/api/v1/drafts/${draft.id}`,
      headers: { ...apiHost(), ...auth },
    });
    assert.equal(deleted.statusCode, 204);

    const publicAfter = await t.app.inject({ method: "GET", url: "/", headers: draftHost(draft.slug) });
    assert.equal(publicAfter.statusCode, 410, "a deleted Draft's host says it was taken down");

    const versionAfter = await addVersion(draft.id, htmlDoc("zombie"), { "if-match": '"1"' });
    assert.equal(versionAfter.statusCode, 404);

    const listed = await t.app.inject({
      method: "GET",
      url: "/api/v1/drafts?status=deleted",
      headers: { ...apiHost(), ...auth },
    });
    assert.ok(listed.json<{ items: DraftBody[] }>().items.some((item) => item.id === draft.id));
  });

  it("paginates the draft list", async () => {
    for (let i = 0; i < 3; i += 1) {
      await createDraft(htmlDoc(`page ${i}`));
    }
    const seen = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
      const page = await t.app.inject({
        method: "GET",
        url: `/api/v1/drafts?limit=2${query}`,
        headers: { ...apiHost(), ...auth },
      });
      assert.equal(page.statusCode, 200, page.body);
      const body = page.json<{ items: DraftBody[]; nextCursor: string | null }>();
      assert.ok(body.items.length <= 2);
      for (const item of body.items) {
        assert.ok(!seen.has(item.id), "pages must not overlap");
        seen.add(item.id);
      }
      cursor = body.nextCursor;
      pages += 1;
    } while (cursor && pages < 20);
    assert.ok(seen.size >= 3);
    assert.ok(pages >= 2);

    const bad = await t.app.inject({
      method: "GET",
      url: "/api/v1/drafts?limit=0",
      headers: { ...apiHost(), ...auth },
    });
    assert.equal(bad.statusCode, 400);

    const badCursor = await t.app.inject({
      method: "GET",
      url: "/api/v1/drafts?cursor=not-a-date",
      headers: { ...apiHost(), ...auth },
    });
    assert.equal(badCursor.statusCode, 400);
    assert.match(badCursor.headers["content-type"] ?? "", /^application\/problem\+json/);
  });

  it("searches the draft list with ?q=", async () => {
    const alpha = (
      await createDraft(htmlDoc("search alpha"), {
        title: "Quarterly Alpha",
        description: "launch checklist",
        repository_name: "acme/corp-site",
      })
    ).json<DraftBody>();
    await createDraft(htmlDoc("search beta"), { title: "Beta Page" });
    const punct = (await createDraft(htmlDoc("search punct"), { title: "50%_off" })).json<DraftBody>();
    const slash = (await createDraft(htmlDoc("search slash"), { title: "back\\slash" })).json<DraftBody>();

    async function list(query: string) {
      const res = await t.app.inject({
        method: "GET",
        url: `/api/v1/drafts?${query}`,
        headers: { ...apiHost(), ...auth },
      });
      assert.equal(res.statusCode, 200, res.body);
      return res.json<{ items: DraftBody[]; nextCursor: string | null }>();
    }
    async function ids(query: string) {
      return (await list(query)).items.map((item) => item.id);
    }

    assert.deepEqual(await ids("q=alpha"), [alpha.id]);
    assert.deepEqual(await ids("q=checklist"), [alpha.id], "matches description");
    assert.deepEqual(await ids("q=corp-site"), [alpha.id], "matches repositoryName");

    assert.deepEqual(await ids("q=quarterly%20alpha"), [alpha.id], "words AND together");
    assert.deepEqual(await ids("q=quarterly%20beta"), [], "a word matching nothing fails the AND");
    assert.deepEqual(await ids("q=QUARTERLY"), [alpha.id], "case-insensitive");

    assert.deepEqual(await ids("q=%25"), [punct.id], "% is literal, not a wildcard");
    assert.deepEqual(await ids("q=50%25_off"), [punct.id], "_ is literal, not a wildcard");
    assert.deepEqual(await ids("q=back%5Cslash"), [slash.id], "\\ matches a literal backslash");

    const none = await list("q=nosuchword");
    assert.deepEqual(none.items, []);
    assert.equal(none.nextCursor, null);
  });

  it("paginates ?q= results within the filtered set", async () => {
    for (let i = 0; i < 3; i += 1) {
      await createDraft(htmlDoc(`wander ${i}`), { title: `Wanderer ${i}` });
    }
    await createDraft(htmlDoc("static"), { title: "Static" });

    const seen = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;
    do {
      const cursorQuery: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
      const page = await t.app.inject({
        method: "GET",
        url: `/api/v1/drafts?q=wander&limit=2${cursorQuery}`,
        headers: { ...apiHost(), ...auth },
      });
      assert.equal(page.statusCode, 200, page.body);
      const body = page.json<{ items: DraftBody[]; nextCursor: string | null }>();
      assert.ok(body.items.length <= 2);
      for (const item of body.items) {
        assert.match(item.title ?? "", /Wanderer/, "pages must stay inside the ?q= set");
        assert.ok(!seen.has(item.id), "pages must not overlap");
        seen.add(item.id);
      }
      cursor = body.nextCursor;
      pages += 1;
    } while (cursor && pages < 20);
    assert.equal(seen.size, 3);
  });

  it("lists each draft with its latest version", async () => {
    const multi = (await createDraft(htmlDoc("multi v1"))).json<DraftBody>();
    assert.equal((await addVersion(multi.id, htmlDoc("multi v2"), { "if-match": '"1"' })).statusCode, 201);
    assert.equal((await addVersion(multi.id, htmlDoc("multi v3"), { "if-match": '"2"' })).statusCode, 201);
    const single = (await createDraft(htmlDoc("single v1"))).json<DraftBody>();

    const listed = await t.app.inject({
      method: "GET",
      url: "/api/v1/drafts?limit=100",
      headers: { ...apiHost(), ...auth },
    });
    assert.equal(listed.statusCode, 200, listed.body);
    const items = listed.json<{ items: DraftBody[] }>().items;
    const multiItem = items.find((item) => item.id === multi.id);
    const singleItem = items.find((item) => item.id === single.id);
    assert.equal(multiItem?.currentVersion, 3);
    assert.equal(multiItem?.versionUrl, `https://${multi.slug}.postplan.test/v/3`);
    assert.equal(singleItem?.currentVersion, 1);
  });

  it("composes ?q= with the status and repository filters", async () => {
    const combo = (
      await createDraft(htmlDoc("combo"), { title: "combo ship", repository_name: "acme/combo" })
    ).json<DraftBody>();
    const free = (await createDraft(htmlDoc("combo-free"), { title: "form ship" })).json<DraftBody>();

    async function idsFor(url: string) {
      const res = await t.app.inject({ method: "GET", url, headers: { ...apiHost(), ...auth } });
      assert.equal(res.statusCode, 200, res.body);
      return res.json<{ items: DraftBody[] }>().items.map((item) => item.id);
    }

    assert.deepEqual(
      await idsFor("/api/v1/drafts?q=ship&repository="),
      [free.id],
      "q= plus the is-null repository filter finds only the draft without a repo",
    );
    assert.deepEqual(
      await idsFor("/api/v1/drafts?q=ship&repository=acme/combo"),
      [combo.id],
      "q= plus exact repository filter",
    );
    assert.deepEqual(await idsFor("/api/v1/drafts?q=ship"), [free.id, combo.id], "unfiltered q= finds both");

    const deleted = await t.app.inject({
      method: "DELETE",
      url: `/api/v1/drafts/${combo.id}`,
      headers: { ...apiHost(), ...auth },
    });
    assert.equal(deleted.statusCode, 204);
    const active = await idsFor("/api/v1/drafts?q=ship");
    assert.ok(!active.includes(combo.id), "q= respects the default active filter");
    assert.deepEqual(await idsFor("/api/v1/drafts?q=ship&status=deleted"), [combo.id]);
  });

  it("rejects version numbers beyond the safe integer range", async () => {
    const draft = (await createDraft(htmlDoc("huge"))).json<DraftBody>();
    const huge = "99999999999999999999";

    const api = await t.app.inject({
      method: "GET",
      url: `/api/v1/drafts/${draft.id}/versions/${huge}`,
      headers: { ...apiHost(), ...auth },
    });
    assert.equal(api.statusCode, 400, api.body);

    const pub = await t.app.inject({ method: "GET", url: `/v/${huge}`, headers: draftHost(draft.slug) });
    assert.equal(pub.statusCode, 404);
  });

  it("404s unknown slugs, bad version paths, and stray paths on draft hosts", async () => {
    const draft = (await createDraft(htmlDoc("paths"))).json<DraftBody>();
    for (const url of ["/v/0", "/v/2", "/v/abc", "/anything"]) {
      const res = await t.app.inject({ method: "GET", url, headers: draftHost(draft.slug) });
      assert.equal(res.statusCode, 404, url);
    }
    const unknown = await t.app.inject({ method: "GET", url: "/", headers: draftHost("nosuchslug") });
    assert.equal(unknown.statusCode, 404);

    const apiOnDraftHost = await t.app.inject({
      method: "GET",
      url: "/api/v1/drafts",
      headers: { ...draftHost(draft.slug), ...auth },
    });
    assert.equal(apiOnDraftHost.statusCode, 404, "the API must not answer on draft subdomains");
  });

  it("adds link-preview tags that point at the Draft's card", async () => {
    const draft = (await createDraft(htmlDoc("preview"), { title: `Cache "hits" <2026>`, description: "Per-workload" })).json<DraftBody>();
    const origin = `https://${draft.slug}.postplan.test`;

    const page = await t.app.inject({ method: "GET", url: "/", headers: draftHost(draft.slug) });
    assert.deepEqual(metaContent(page.body, "og:title"), ["Cache &quot;hits&quot; &lt;2026&gt;"]);
    assert.deepEqual(metaContent(page.body, "og:description"), ["Per-workload"]);
    assert.deepEqual(metaContent(page.body, "og:url"), [`${origin}/`]);
    assert.deepEqual(metaContent(page.body, "og:image"), [`${origin}/og.png`]);
    assert.deepEqual(metaContent(page.body, "twitter:card"), ["summary_large_image"]);

    const pinned = await t.app.inject({ method: "GET", url: "/v/1", headers: draftHost(draft.slug) });
    assert.deepEqual(metaContent(pinned.body, "og:url"), [`${origin}/v/1`]);
    assert.deepEqual(metaContent(pinned.body, "og:image"), [`${origin}/v/1/og.png`]);

    const renamed = await t.app.inject({
      method: "PATCH",
      url: `/api/v1/drafts/${draft.id}`,
      headers: { ...apiHost(), ...auth },
      payload: { title: "Renamed" },
    });
    assert.equal(renamed.statusCode, 200, renamed.body);
    const retitled = await t.app.inject({
      method: "GET",
      url: "/",
      headers: { ...draftHost(draft.slug), "if-none-match": String(page.headers.etag) },
    });
    assert.equal(retitled.statusCode, 200, "a title edit changes the served tags, so the old ETag must miss");
    assert.deepEqual(metaContent(retitled.body, "og:title"), ["Renamed"]);
  });

  it("leaves link-preview tags the Draft declares itself", async () => {
    const html =
      '<!doctype html><html><head><meta property="og:image" content="https://example.com/mine.png">' +
      '<meta name="twitter:card" content="summary"><title>own</title></head><body>own</body></html>';
    const draft = (await createDraft(html, { title: "Own preview" })).json<DraftBody>();
    const page = await t.app.inject({ method: "GET", url: "/", headers: draftHost(draft.slug) });
    assert.deepEqual(metaContent(page.body, "og:image"), ["https://example.com/mine.png"]);
    assert.deepEqual(metaContent(page.body, "og:image:width"), []);
    assert.deepEqual(metaContent(page.body, "twitter:card"), ["summary"]);
    assert.deepEqual(metaContent(page.body, "og:title"), ["Own preview"]);
  });

  it("serves a 1200x630 PNG card for the latest and pinned versions", async () => {
    const draft = (await createDraft(htmlDoc("card"), { title: "Card title" })).json<DraftBody>();

    const card = await t.app.inject({ method: "GET", url: "/og.png", headers: draftHost(draft.slug) });
    assert.equal(card.statusCode, 200);
    assert.equal(card.headers["content-type"], "image/png");
    assert.equal(card.headers["cache-control"], "public, max-age=60, must-revalidate");
    assert.equal(card.headers["x-content-type-options"], "nosniff");
    const meta = await sharp(card.rawPayload).metadata();
    assert.equal(meta.format, "png");
    assert.equal(meta.width, 1200);
    assert.equal(meta.height, 630);

    const etag = String(card.headers.etag);
    assert.match(etag, /^"og-[0-9a-f]{24}"$/);
    const cached = await t.app.inject({
      method: "GET",
      url: "/og.png",
      headers: { ...draftHost(draft.slug), "if-none-match": etag },
    });
    assert.equal(cached.statusCode, 304);

    const pinned = await t.app.inject({ method: "GET", url: "/v/1/og.png", headers: draftHost(draft.slug) });
    assert.equal(pinned.statusCode, 200);
    assert.equal(pinned.headers["content-type"], "image/png");

    await addVersion(draft.id, htmlDoc("card v2"), { "if-match": '"1"' });
    const bumped = await t.app.inject({ method: "GET", url: "/og.png", headers: draftHost(draft.slug) });
    assert.notEqual(bumped.headers.etag, etag, "the card shows the version, so a publish changes it");

    for (const url of ["/v/3/og.png", "/v/abc/og.png"]) {
      const missing = await t.app.inject({ method: "GET", url, headers: draftHost(draft.slug) });
      assert.equal(missing.statusCode, 404, url);
    }
    const unknown = await t.app.inject({ method: "GET", url: "/og.png", headers: draftHost("nosuchslug") });
    assert.equal(unknown.statusCode, 404);
  });

  it("renders a card for an untitled Draft from its HTML and hides it once deleted", async () => {
    const draft = (await createDraft(htmlDoc("untitled"))).json<DraftBody>();
    const card = await t.app.inject({ method: "GET", url: "/og.png", headers: draftHost(draft.slug) });
    assert.equal(card.statusCode, 200);
    assert.equal(card.headers["content-type"], "image/png");

    const deleted = await t.app.inject({
      method: "DELETE",
      url: `/api/v1/drafts/${draft.id}`,
      headers: { ...apiHost(), ...auth },
    });
    assert.equal(deleted.statusCode, 204);
    const gone = await t.app.inject({ method: "GET", url: "/og.png", headers: draftHost(draft.slug) });
    assert.equal(gone.statusCode, 410);
  });

  it("stores each card in S3 once and serves it from there after a redeploy", async () => {
    const draft = (await createDraft(htmlDoc("stored"), { title: "Stored card", description: "kept across deploys" })).json<DraftBody>();
    const bucket = t.config.s3Bucket;
    const prefix = `og/${draft.id}/`;
    const cardKeys = () => t.s3.keysWithPrefix(bucket, prefix);

    const first = await t.app.inject({ method: "GET", url: "/og.png", headers: draftHost(draft.slug) });
    assert.equal(first.statusCode, 200);
    const etag = String(first.headers.etag);
    const key = `og/${draft.id}/v1/${etag.slice(4, 28)}.png`;
    assert.deepEqual(cardKeys(), [key]);
    assert.deepEqual(t.s3.objects.get(`${bucket}/${key}`)?.bytes, first.rawPayload);

    const writesBefore = t.s3.writes.length;
    const redeployed = await t.redeploy();
    const fromStorage = await redeployed.inject({ method: "GET", url: "/og.png", headers: draftHost(draft.slug) });
    assert.equal(fromStorage.statusCode, 200);
    assert.equal(fromStorage.headers.etag, etag);
    assert.deepEqual(fromStorage.rawPayload, first.rawPayload);
    assert.equal(t.s3.writes.length, writesBefore, "a stored card is not rendered and written again");

    const revalidated = await redeployed.inject({
      method: "GET",
      url: "/og.png",
      headers: { ...draftHost(draft.slug), "if-none-match": etag },
    });
    assert.equal(revalidated.statusCode, 304);
    assert.equal(revalidated.rawPayload.byteLength, 0);

    const patched = await t.app.inject({
      method: "PATCH",
      url: `/api/v1/drafts/${draft.id}`,
      headers: { ...apiHost(), ...auth },
      payload: { title: "Renamed card" },
    });
    assert.equal(patched.statusCode, 200, patched.body);
    const renamed = await t.app.inject({ method: "GET", url: "/og.png", headers: draftHost(draft.slug) });
    const renamedKey = `og/${draft.id}/v1/${String(renamed.headers.etag).slice(4, 28)}.png`;
    assert.notEqual(renamedKey, key);
    await eventually(() => cardKeys().length === 1, "the replaced card is removed");
    assert.deepEqual(cardKeys(), [renamedKey]);

    const pinned = await t.app.inject({ method: "GET", url: "/v/1/og.png", headers: draftHost(draft.slug) });
    assert.equal(pinned.statusCode, 200);
    assert.deepEqual(cardKeys(), [renamedKey], "the pinned card of the latest Version is the same object");

    const deleted = await t.app.inject({ method: "DELETE", url: `/api/v1/drafts/${draft.id}`, headers: { ...apiHost(), ...auth } });
    assert.equal(deleted.statusCode, 204);
    await eventually(() => cardKeys().length === 0, "deleting the Draft removes its cards");
  });

  it("still serves a card when S3 cannot be read or written", async () => {
    const draft = (await createDraft(htmlDoc("flaky"), { title: "Flaky storage", description: "S3 is down" })).json<DraftBody>();
    t.s3.failWith = Object.assign(new Error("connect ECONNREFUSED"), { name: "Error" });
    try {
      const card = await t.app.inject({ method: "GET", url: "/og.png", headers: draftHost(draft.slug) });
      assert.equal(card.statusCode, 200);
      assert.equal(card.headers["content-type"], "image/png");
      assert.equal((await sharp(card.rawPayload).metadata()).width, 1200);
    } finally {
      t.s3.failWith = null;
    }
    assert.deepEqual(t.s3.keysWithPrefix(t.config.s3Bucket, `og/${draft.id}/`), []);
  });
});
