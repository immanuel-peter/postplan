import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import sharp from "sharp";
import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { assets, orphanObjects } from "../../src/db/schema.js";
import { backfillThumbnails, getAsset } from "../../src/services/assets.js";
import {
  apiHost,
  assetsHost,
  auth,
  multipart,
  skipWithoutDb,
  startTestApp,
  type TestApp,
} from "../helpers/app.js";

type AssetBody = {
  id: string;
  url: string;
  contentType: string;
  byteSize: number;
  sha256: string;
  filename: string | null;
  description: string | null;
};

describe("assets", { skip: skipWithoutDb }, () => {
  let t: TestApp;

  before(async () => {
    t = await startTestApp();
  });
  after(async () => {
    await t?.close();
  });

  async function upload(filename: string, contentType: string, data: Buffer | string, description?: string) {
    const form = multipart([
      { name: "file", filename, contentType, data },
      ...(description === undefined ? [] : [{ name: "description", value: description }]),
    ]);
    return t.app.inject({
      method: "POST",
      url: "/api/v1/assets",
      headers: { ...apiHost(), ...auth, ...form.headers },
      payload: form.payload,
    });
  }

  it("searches the asset list with ?q=", async () => {
    const report = (await upload("quarterly-report.pdf", "application/pdf", "numbered pages", "Q3 figures")).json<AssetBody>();
    const discount = (await upload("50%_off.png", "image/png", "sale banner bytes", "winter deal")).json<AssetBody>();
    await upload("logo.png", "image/png", "pixel bytes");

    async function ids(query: string) {
      const res = await t.app.inject({
        method: "GET",
        url: `/api/v1/assets?${query}`,
        headers: { ...apiHost(), ...auth },
      });
      assert.equal(res.statusCode, 200, res.body);
      const body = res.json<{ items: AssetBody[]; nextCursor: string | null }>();
      return body;
    }

    assert.deepEqual((await ids("q=quarterly")).items.map((a) => a.id), [report.id], "matches filename");
    assert.deepEqual((await ids("q=figures")).items.map((a) => a.id), [report.id], "matches description");
    assert.deepEqual((await ids("q=quarterly%20figures")).items.map((a) => a.id), [report.id], "words AND together");
    assert.deepEqual((await ids("q=quarterly%20deal")).items, [], "a word matching nothing fails the AND");
    assert.deepEqual((await ids("q=QUARTERLY")).items.map((a) => a.id), [report.id], "case-insensitive");
    assert.deepEqual((await ids("q=%25")).items.map((a) => a.id), [discount.id], "% is literal, not a wildcard");
    assert.deepEqual((await ids("q=quarterly%20numbers")).items, [], "does not search upload bytes");

    const none = await ids("q=nosuchword");
    assert.deepEqual(none.items, []);
    assert.equal(none.nextCursor, null);
  });

  it("paginates ?q= asset results within the filtered set", async () => {
    for (const name of ["wand-a.png", "wand-b.png", "wand-c.png"]) {
      await upload(name, "image/png", `${name} bytes`);
    }
    await upload("still.png", "image/png", "not a wand");

    const walk = await t.app.inject({
      method: "GET",
      url: "/api/v1/assets?q=wand&limit=2",
      headers: { ...apiHost(), ...auth },
    });
    assert.equal(walk.statusCode, 200, walk.body);
    const first = walk.json<{ items: AssetBody[]; nextCursor: string | null }>();
    assert.ok(first.items.length <= 2);
    assert.ok(first.items.every((item) => item.filename?.startsWith("wand-")));
    assert.ok(first.nextCursor !== null);

    const second = await t.app.inject({
      method: "GET",
      url: `/api/v1/assets?q=wand&limit=2&cursor=${encodeURIComponent(first.nextCursor)}`,
      headers: { ...apiHost(), ...auth },
    });
    assert.equal(second.statusCode, 200, second.body);
    const secondBody = second.json<{ items: AssetBody[]; nextCursor: string | null }>();
    assert.ok(secondBody.items.every((item) => item.filename?.startsWith("wand-")));
    assert.ok(
      secondBody.items.every((item) => !first.items.some((seen) => seen.id === item.id)),
      "pages must not overlap",
    );
    assert.equal(secondBody.nextCursor, null);

    const badCursor = await t.app.inject({
      method: "GET",
      url: "/api/v1/assets?cursor=not-a-date",
      headers: { ...apiHost(), ...auth },
    });
    assert.equal(badCursor.statusCode, 400);
    assert.match(badCursor.headers["content-type"] ?? "", /^application\/problem\+json/);
  });

  it("uploads, serves publicly with CORS, supports ranges, and deletes", async () => {
    const bytes = Buffer.from("0123456789");
    const created = await upload("digits.txt", "text/plain", bytes, "  some digits ");
    assert.equal(created.statusCode, 201, created.body);
    const asset = created.json<AssetBody>();
    assert.equal(asset.byteSize, 10);
    assert.equal(asset.description, "some digits");
    assert.equal(asset.url, `https://assets.postplan.test/${asset.id}.txt`);

    const path = `/${asset.id}.txt`;
    const served = await t.app.inject({ method: "GET", url: path, headers: assetsHost() });
    assert.equal(served.statusCode, 200);
    assert.equal(served.body, "0123456789");
    assert.equal(served.headers["access-control-allow-origin"], "*");
    assert.equal(served.headers["x-content-type-options"], "nosniff");
    assert.equal(served.headers.etag, `"${asset.sha256}"`);
    assert.equal(served.headers["content-disposition"], 'inline; filename="digits.txt"');
    assert.equal(served.headers["cache-control"], "public, max-age=31536000, s-maxage=60");

    const download = await t.app.inject({ method: "GET", url: `${path}?download=1`, headers: assetsHost() });
    assert.equal(download.statusCode, 200);
    assert.equal(download.body, "0123456789");
    assert.equal(download.headers["content-disposition"], 'attachment; filename="digits.txt"');

    const notModified = await t.app.inject({
      method: "GET",
      url: path,
      headers: { ...assetsHost(), "if-none-match": `"${asset.sha256}"` },
    });
    assert.equal(notModified.statusCode, 304);
    assert.equal(notModified.headers["cache-control"], "public, max-age=31536000, s-maxage=60");

    const ranged = await t.app.inject({ method: "GET", url: path, headers: { ...assetsHost(), range: "bytes=2-4" } });
    assert.equal(ranged.statusCode, 206);
    assert.equal(ranged.body, "234");
    assert.equal(ranged.headers["content-range"], "bytes 2-4/10");
    assert.equal(ranged.headers["cache-control"], "public, max-age=31536000, s-maxage=60");

    const rangedDownload = await t.app.inject({
      method: "GET",
      url: `${path}?download=1`,
      headers: { ...assetsHost(), range: "bytes=2-4" },
    });
    assert.equal(rangedDownload.statusCode, 206);
    assert.equal(rangedDownload.body, "234");
    assert.equal(rangedDownload.headers["content-range"], "bytes 2-4/10");
    assert.equal(rangedDownload.headers["content-disposition"], 'attachment; filename="digits.txt"');

    const suffix = await t.app.inject({ method: "GET", url: path, headers: { ...assetsHost(), range: "bytes=-3" } });
    assert.equal(suffix.statusCode, 206);
    assert.equal(suffix.body, "789");

    const bad = await t.app.inject({ method: "GET", url: path, headers: { ...assetsHost(), range: "bytes=50-" } });
    assert.equal(bad.statusCode, 416);
    assert.equal(bad.headers["content-range"], "bytes */10");

    const deleted = await t.app.inject({
      method: "DELETE",
      url: `/api/v1/assets/${asset.id}`,
      headers: { ...apiHost(), ...auth },
    });
    assert.equal(deleted.statusCode, 204);
    const gone = await t.app.inject({ method: "GET", url: path, headers: assetsHost() });
    assert.equal(gone.statusCode, 404);
  });

  it("infers common file types from generic uploads and serves the stored type", async () => {
    for (const [filename, expectedType] of [
      ["clip.mp4", "video/mp4"],
      ["sound.mp3", "audio/mpeg"],
      ["data.csv", "text/csv"],
      ["unknown.bin", "application/octet-stream"],
    ] as const) {
      const bytes = Buffer.from(`content for ${filename}`);
      const created = await upload(filename, "application/octet-stream", bytes);
      assert.equal(created.statusCode, 201, created.body);
      const asset = created.json<AssetBody>();
      assert.equal(asset.contentType, expectedType, filename);

      const read = await t.app.inject({
        method: "GET", url: `/api/v1/assets/${asset.id}`, headers: { ...apiHost(), ...auth },
      });
      assert.equal(read.statusCode, 200, read.body);
      assert.equal(read.json<AssetBody>().contentType, expectedType, filename);

      const served = await t.app.inject({
        method: "GET", url: new URL(asset.url).pathname, headers: assetsHost(),
      });
      assert.equal(served.statusCode, 200);
      assert.equal(served.headers["content-type"], expectedType, filename);
      assert.deepEqual(served.rawPayload, bytes);
      assert.equal(served.headers["x-content-type-options"], "nosniff");
    }
  });

  it("refuses HTML and JavaScript by type or extension", async () => {
    for (const [name, type] of [
      ["page.html", "text/html"],
      ["page.html", "application/octet-stream"],
      ["page.txt", "text/html; charset=utf-8"],
      ["script.js", "text/plain"],
      ["module.mjs", "application/octet-stream"],
      ["app.bin", "application/javascript"],
    ] as const) {
      const res = await upload(name, type, "alert(1)");
      assert.equal(res.statusCode, 400, `${name} as ${type}`);
    }
  });

  it("requires a file", async () => {
    const form = multipart([{ name: "description", value: "no file" }]);
    const res = await t.app.inject({
      method: "POST",
      url: "/api/v1/assets",
      headers: { ...apiHost(), ...auth, ...form.headers },
      payload: form.payload,
    });
    assert.equal(res.statusCode, 400);
  });

  it("patches the description", async () => {
    const asset = (await upload("a.png", "image/png", Buffer.from([0x89, 0x50]))).json<AssetBody>();
    const patched = await t.app.inject({
      method: "PATCH",
      url: `/api/v1/assets/${asset.id}`,
      headers: { ...apiHost(), ...auth },
      payload: { description: "a tiny png" },
    });
    assert.equal(patched.statusCode, 200, patched.body);
    assert.equal(patched.json<AssetBody>().description, "a tiny png");

    const cleared = await t.app.inject({
      method: "PATCH",
      url: `/api/v1/assets/${asset.id}`,
      headers: { ...apiHost(), ...auth },
      payload: { description: null },
    });
    assert.equal(cleared.json<AssetBody>().description, null);
  });

  async function patch(id: string, payload: Record<string, unknown>) {
    return t.app.inject({ method: "PATCH", url: `/api/v1/assets/${id}`, headers: { ...apiHost(), ...auth }, payload });
  }

  it("renames an asset without changing its URL, bytes, or description", async () => {
    const asset = (await upload("chart-final-v2.PNG", "image/png", "pixel bytes", "Q3 chart")).json<AssetBody>();
    const renamed = await patch(asset.id, { filename: "  q3-revenue.PNG " });
    assert.equal(renamed.statusCode, 200, renamed.body);
    assert.deepEqual(renamed.json<AssetBody>(), { ...asset, filename: "q3-revenue.PNG" });

    const served = await t.app.inject({ method: "GET", url: `${new URL(asset.url).pathname}?download=1`, headers: assetsHost() });
    assert.equal(served.body, "pixel bytes");
    assert.equal(served.headers["content-disposition"], 'attachment; filename="q3-revenue.PNG"');

    const both = await patch(asset.id, { filename: "q3.png", description: null });
    assert.deepEqual(both.json<AssetBody>(), { ...asset, filename: "q3.png", description: null });
  });

  it("rejects a rename that is empty, unsafe, too long, or changes the extension", async () => {
    const png = (await upload("chart.png", "image/png", "pixels")).json<AssetBody>();
    const bare = (await upload("LICENSE", "text/plain", "MIT")).json<AssetBody>();
    for (const [asset, filename, detail] of [
      [png, "", /can't be empty/],
      [png, null, /can't be empty/],
      [png, " .png", /can't be empty/],
      [png, "chart", /must keep its \.png extension/],
      [png, "chart.html", /must keep its \.png extension/],
      [png, "a/b.png", /slashes or control characters/],
      [png, "a\\b.png", /slashes or control characters/],
      [png, "a\u0000b.png", /slashes or control characters/],
      [png, `${"a".repeat(252)}.png`, /exceeds 255 characters/],
      [bare, "LICENSE.html", /can't gain an extension/],
    ] as const) {
      const res = await patch(asset.id, { filename, description: "not saved" });
      assert.equal(res.statusCode, 400, `${filename}: ${res.body}`);
      assert.match(res.json<{ detail: string }>().detail, detail);
      const stored = await getAsset(t.db, asset.id);
      assert.ok(!("kind" in stored));
      assert.deepEqual([stored.filename, stored.description], [asset.filename, null]);
    }
    assert.equal((await patch(png.id, { filename: `${"a".repeat(251)}.png` })).statusCode, 200);
    assert.equal((await patch(bare.id, { filename: "COPYING" })).json<AssetBody>().filename, "COPYING");
    assert.equal((await patch("NOPE", { filename: "x.png" })).statusCode, 404);
  });

  it("encodes non-ASCII filenames in Content-Disposition", async () => {
    const asset = (await upload("résumé.pdf", "application/pdf", Buffer.from("%PDF-1.4"))).json<AssetBody>();
    const served = await t.app.inject({ method: "GET", url: `/${asset.id}.pdf`, headers: assetsHost() });
    assert.equal(
      served.headers["content-disposition"],
      "inline; filename=\"r_sum_.pdf\"; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf",
    );
    const download = await t.app.inject({ method: "GET", url: `/${asset.id}.pdf?download=1`, headers: assetsHost() });
    assert.equal(
      download.headers["content-disposition"],
      "attachment; filename=\"r_sum_.pdf\"; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf",
    );
  });

  it("serves an immutable WebP thumbnail for images and removes it on delete", async () => {
    const png = await sharp({ create: { width: 1600, height: 1200, channels: 3, background: "#2050c0" } }).png().toBuffer();
    const created = await upload("big.png", "image/png", png);
    assert.equal(created.statusCode, 201, created.body);
    const { id } = created.json<AssetBody>();
    const record = await getAsset(t.db, id);
    assert.ok(!("kind" in record));
    assert.equal(record.thumbKey, `thumbs/${id}.webp`);
    assert.match(record.thumbColor ?? "", /^#[0-9a-f]{6}$/);

    const thumb = await t.app.inject({ method: "GET", url: `/thumbs/${id}.webp`, headers: assetsHost() });
    assert.equal(thumb.statusCode, 200);
    assert.equal(thumb.headers["content-type"], "image/webp");
    assert.equal(thumb.headers["cache-control"], "public, max-age=31536000, s-maxage=60");
    assert.equal(thumb.headers["cross-origin-resource-policy"], "cross-origin");
    assert.ok(thumb.rawPayload.byteLength < png.byteLength / 4);
    assert.equal((await sharp(thumb.rawPayload).metadata()).format, "webp");

    const notModified = await t.app.inject({
      method: "GET",
      url: `/thumbs/${id}.webp`,
      headers: { ...assetsHost(), "if-none-match": String(thumb.headers.etag) },
    });
    assert.equal(notModified.statusCode, 304);

    const deleted = await t.app.inject({ method: "DELETE", url: `/api/v1/assets/${id}`, headers: { ...apiHost(), ...auth } });
    assert.equal(deleted.statusCode, 204);
    assert.equal(t.s3.has(t.config.s3Bucket, `thumbs/${id}.webp`), false);
    const gone = await t.app.inject({ method: "GET", url: `/thumbs/${id}.webp`, headers: assetsHost() });
    assert.equal(gone.statusCode, 404);
  });

  it("serves an immutable WebP preview with the original's size and removes it on delete", async () => {
    const png = await sharp({ create: { width: 2400, height: 1800, channels: 3, background: "#000", noise: { type: "gaussian", mean: 128, sigma: 40 } } }).png().toBuffer();
    const { id } = (await upload("wide.png", "image/png", png)).json<AssetBody>();
    const record = await getAsset(t.db, id);
    assert.ok(!("kind" in record));
    assert.equal(record.previewKey, `previews/${id}.webp`);
    assert.deepEqual([record.width, record.height], [2400, 1800]);

    const preview = await t.app.inject({ method: "GET", url: `/previews/${id}.webp`, headers: assetsHost() });
    assert.equal(preview.statusCode, 200);
    assert.equal(preview.headers["content-type"], "image/webp");
    assert.equal(preview.headers["cache-control"], "public, max-age=31536000, s-maxage=60");
    assert.ok(preview.rawPayload.byteLength < png.byteLength / 4, `${preview.rawPayload.byteLength} of ${png.byteLength} bytes`);
    const meta = await sharp(preview.rawPayload).metadata();
    assert.deepEqual([meta.width, meta.height], [1600, 1200]);
    assert.notEqual(preview.headers.etag, (await t.app.inject({ method: "GET", url: `/thumbs/${id}.webp`, headers: assetsHost() })).headers.etag);

    const deleted = await t.app.inject({ method: "DELETE", url: `/api/v1/assets/${id}`, headers: { ...apiHost(), ...auth } });
    assert.equal(deleted.statusCode, 204);
    assert.equal(t.s3.has(t.config.s3Bucket, `previews/${id}.webp`), false);
    const gone = await t.app.inject({ method: "GET", url: `/previews/${id}.webp`, headers: assetsHost() });
    assert.equal(gone.statusCode, 404);
  });

  it("has no thumbnail for files it cannot preview", async () => {
    const created = await upload("notes.txt", "text/plain", "hello");
    const { id } = created.json<AssetBody>();
    const record = await getAsset(t.db, id);
    assert.ok(!("kind" in record));
    assert.equal(record.thumbKey, null);
    for (const url of [`/thumbs/${id}.webp`, `/thumbs/${id}.png`, "/thumbs/NOPE.webp"]) {
      const res = await t.app.inject({ method: "GET", url, headers: assetsHost() });
      assert.equal(res.statusCode, 404, url);
    }
  });

  it("backfills thumbnails for assets uploaded before thumbnails existed", async () => {
    const png = await sharp({ create: { width: 400, height: 300, channels: 3, background: "#30a030" } }).png().toBuffer();
    const { id } = (await upload("old.png", "image/png", png)).json<AssetBody>();
    await t.db.update(assets).set({ thumbKey: null, thumbColor: null }).where(eq(assets.id, id));
    t.s3.objects.delete(`${t.config.s3Bucket}/thumbs/${id}.webp`);

    assert.equal(await backfillThumbnails({ db: t.db, s3: t.s3.asClient(), bucket: t.config.s3Bucket }), 1);
    const record = await getAsset(t.db, id);
    assert.ok(!("kind" in record));
    assert.equal(record.thumbKey, `thumbs/${id}.webp`);
    assert.ok(t.s3.has(t.config.s3Bucket, `thumbs/${id}.webp`));
    assert.equal(await backfillThumbnails({ db: t.db, s3: t.s3.asClient(), bucket: t.config.s3Bucket }), 0);
  });

  it("backfills previews and sizes for assets that only have a thumbnail", async () => {
    const png = await sharp({ create: { width: 2000, height: 1000, channels: 3, background: "#000", noise: { type: "gaussian", mean: 128, sigma: 40 } } }).png().toBuffer();
    const { id } = (await upload("thumbed.png", "image/png", png)).json<AssetBody>();
    await t.db.update(assets).set({ previewKey: null, width: null, height: null }).where(eq(assets.id, id));
    t.s3.objects.delete(`${t.config.s3Bucket}/previews/${id}.webp`);

    assert.equal(await backfillThumbnails({ db: t.db, s3: t.s3.asClient(), bucket: t.config.s3Bucket }), 1);
    const record = await getAsset(t.db, id);
    assert.ok(!("kind" in record));
    assert.equal(record.previewKey, `previews/${id}.webp`);
    assert.deepEqual([record.width, record.height], [2000, 1000]);
    assert.ok(t.s3.has(t.config.s3Bucket, `previews/${id}.webp`));
    assert.equal(await backfillThumbnails({ db: t.db, s3: t.s3.asClient(), bucket: t.config.s3Bucket }), 0);
  });

  /** Runs backfill while counting the originals it downloads; `onThumbPut` runs before a thumbnail write lands. */
  async function backfillCounting(onThumbPut?: () => Promise<void>) {
    const send = t.s3.send.bind(t.s3);
    let downloads = 0;
    t.s3.send = async (command: unknown) => {
      if (command instanceof GetObjectCommand) {
        downloads++;
      }
      if (onThumbPut && command instanceof PutObjectCommand && command.input.Key?.startsWith("thumbs/")) {
        await onThumbPut();
      }
      return send(command);
    };
    try {
      const made = await backfillThumbnails({ db: t.db, s3: t.s3.asClient(), bucket: t.config.s3Bucket });
      return { made, downloads };
    } finally {
      t.s3.send = send;
    }
  }

  it("marks files it cannot preview so backfill never downloads them again", async () => {
    const { id } = (await upload("broken.png", "image/png", "\x89PNG not really")).json<AssetBody>();
    const uploaded = await getAsset(t.db, id);
    assert.ok(!("kind" in uploaded));
    assert.equal(uploaded.thumbKey, null);
    assert.ok(uploaded.thumbFailedAt instanceof Date, "a failed preview at upload is recorded");

    await t.db.update(assets).set({ thumbFailedAt: null }).where(eq(assets.id, id));
    const first = await backfillCounting();
    assert.equal(first.made, 0);
    assert.equal(first.downloads, 1);
    const marked = await getAsset(t.db, id);
    assert.ok(!("kind" in marked) && marked.thumbFailedAt instanceof Date, "backfill records the failure");

    const second = await backfillCounting();
    assert.deepEqual(second, { made: 0, downloads: 0 });
  });

  it("records the thumbnail as an orphan when its asset is deleted mid-backfill", async () => {
    const png = await sharp({ create: { width: 200, height: 150, channels: 3, background: "#808080" } }).png().toBuffer();
    const { id } = (await upload("racing.png", "image/png", png)).json<AssetBody>();
    await t.db.update(assets).set({ thumbKey: null, thumbColor: null }).where(eq(assets.id, id));

    const { made } = await backfillCounting(async () => {
      await t.db.delete(assets).where(eq(assets.id, id));
    });
    assert.equal(made, 0);
    const orphans = await t.db.select().from(orphanObjects).where(eq(orphanObjects.objectKey, `thumbs/${id}.webp`));
    assert.equal(orphans.length, 1);
  });

  it("serves the asset favicon on the assets host", async () => {
    for (const [url, type] of [["/favicon.ico", "image/x-icon"], ["/favicon.svg", "image/svg+xml"], ["/apple-touch-icon.png", "image/png"]] as const) {
      const res = await t.app.inject({ method: "GET", url, headers: assetsHost() });
      assert.equal(res.statusCode, 200, url);
      assert.equal(res.headers["content-type"], type, url);
      assert.ok(res.rawPayload.length > 0, url);
    }
  });

  it("serves a media viewer at /view/:id for image, video, and audio, and redirects other files to raw", async () => {
    const png = await sharp({ create: { width: 800, height: 600, channels: 3, background: "#2050c0" } }).png().toBuffer();
    const image = (await upload("diagram.png", "image/png", png, "Architecture sketch")).json<AssetBody>();
    const video = (await upload("clip.mp4", "video/mp4", "mp4 bytes", "Short walkthrough")).json<AssetBody>();
    const audio = (await upload("voice.mp3", "audio/mpeg", "mp3 bytes", "Voice note")).json<AssetBody>();
    const doc = (await upload("notes.pdf", "application/pdf", "%PDF-1.4")).json<AssetBody>();

    const imgView = await t.app.inject({ method: "GET", url: `/view/${image.id}`, headers: assetsHost() });
    assert.equal(imgView.statusCode, 200, imgView.body);
    assert.match(imgView.headers["content-type"] ?? "", /^text\/html/);
    assert.equal(imgView.headers["cache-control"], "public, max-age=60, must-revalidate");
    assert.equal(imgView.headers["x-frame-options"], "DENY");
    assert.equal(imgView.headers["x-content-type-options"], "nosniff");
    assert.match(imgView.headers["content-security-policy"] ?? "", /script-src 'sha256-/);
    assert.ok(imgView.body.includes(`src="/${image.id}.png"`));
    assert.ok(imgView.body.includes(`href="/${image.id}.png"`));
    assert.ok(imgView.body.includes(`href="/${image.id}.png?download=1"`));
    assert.ok(imgView.body.includes("800×600"));
    assert.ok(imgView.body.includes(`alt="Architecture sketch"`));

    const notModified = await t.app.inject({
      method: "GET",
      url: `/view/${image.id}`,
      headers: { ...assetsHost(), "if-none-match": String(imgView.headers.etag) },
    });
    assert.equal(notModified.statusCode, 304);
    assert.equal(notModified.headers["cache-control"], "public, max-age=60, must-revalidate");

    const vidView = await t.app.inject({ method: "GET", url: `/view/${video.id}`, headers: assetsHost() });
    assert.equal(vidView.statusCode, 200, vidView.body);
    assert.match(vidView.body, new RegExp(`<video class="viewer-video" src="/${video.id}\\.mp4"[^>]* controls playsinline`));
    assert.ok(vidView.body.includes("Short walkthrough"));
    assert.doesNotMatch(vidView.headers["content-security-policy"] ?? "", /script-src/);

    const audView = await t.app.inject({ method: "GET", url: `/view/${audio.id}`, headers: assetsHost() });
    assert.equal(audView.statusCode, 200, audView.body);
    assert.match(audView.body, new RegExp(`<audio class="viewer-audio" src="/${audio.id}\\.mp3" controls`));
    assert.ok(audView.body.includes("Voice note"));
    assert.doesNotMatch(audView.headers["content-security-policy"] ?? "", /script-src/);

    const pdfView = await t.app.inject({ method: "GET", url: `/view/${doc.id}`, headers: assetsHost() });
    assert.equal(pdfView.statusCode, 302);
    assert.equal(pdfView.headers.location, `/${doc.id}.pdf`);

    const missing = await t.app.inject({ method: "GET", url: "/view/NOPE", headers: assetsHost() });
    assert.equal(missing.statusCode, 404);
  });

  it("404s unknown ids and other paths on the assets host", async () => {
    for (const url of ["/NOPE", "/NOPE.png", "/a/b/c"]) {
      const res = await t.app.inject({ method: "GET", url, headers: assetsHost() });
      assert.equal(res.statusCode, 404, url);
    }
  });
});
