import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import sharp from "sharp";
import { makeRenditions, PREVIEW_EDGE, THUMB_HEIGHT, THUMB_WIDTH } from "../../src/lib/thumbnails.js";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

function solidPng(width: number, height: number, color: string): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: color } }).png().toBuffer();
}

describe("makeRenditions", () => {
  it("shrinks an image to a small WebP and reports its dominant colour", async () => {
    const thumb = await makeRenditions(await solidPng(2000, 1200, "#d03030"), "image/png");
    assert.ok(thumb);
    const meta = await sharp(thumb.thumb).metadata();
    assert.equal(meta.format, "webp");
    assert.equal(meta.width, THUMB_WIDTH);
    assert.equal(meta.height, THUMB_HEIGHT);
    assert.ok(thumb.thumb.byteLength < 2048, `${thumb.thumb.byteLength} bytes`);
    assert.match(thumb.color, /^#[0-9a-f]{6}$/);
    assert.ok(Number.parseInt(thumb.color.slice(1, 3), 16) > 0xb0, `${thumb.color} is mostly red`);
  });

  it("makes a display-size WebP preview and reports the upright size of the original", async () => {
    const tall = await sharp({ create: { width: 3000, height: 2000, channels: 3, background: "#3060c0" } })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer();
    const renditions = await makeRenditions(tall, "image/jpeg");
    assert.ok(renditions?.preview);
    assert.deepEqual([renditions.width, renditions.height], [2000, 3000]);
    const meta = await sharp(renditions.preview).metadata();
    assert.equal(meta.format, "webp");
    assert.deepEqual([meta.width, meta.height], [Math.round((PREVIEW_EDGE * 2) / 3), PREVIEW_EDGE]);
  });

  it("shows the original instead of a preview for animated GIFs and images smaller than their preview", async () => {
    const gif = await sharp({ create: { width: 400, height: 300, channels: 3, background: "#808080" } }).gif().toBuffer();
    const fromGif = await makeRenditions(gif, "image/gif");
    assert.ok(fromGif);
    assert.equal(fromGif.preview, null);
    assert.deepEqual([fromGif.width, fromGif.height], [400, 300]);

    const tiny = await sharp({ create: { width: 16, height: 16, channels: 3, background: "#000" } }).webp().toBuffer();
    assert.equal((await makeRenditions(tiny, "image/webp"))?.preview, null);
  });

  it("returns null for files it cannot preview", async () => {
    assert.equal(await makeRenditions(Buffer.from("\x89PNG fake"), "image/png"), null);
    assert.equal(await makeRenditions(Buffer.from("hello"), "text/plain"), null);
    assert.equal(await makeRenditions(Buffer.from("<svg/>"), "image/svg+xml"), null);
    assert.equal(await makeRenditions(Buffer.from("not a video"), "video/mp4"), null);
  });

  it("takes a poster frame from a video", { skip: hasFfmpeg ? false : "ffmpeg is not installed" }, async () => {
    const video = execFileSync(
      "ffmpeg",
      ["-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=320x240:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "-"],
      { maxBuffer: 10 * 1024 * 1024 },
    );
    const thumb = await makeRenditions(video, "video/mp4");
    assert.ok(thumb);
    assert.equal((await sharp(thumb.thumb).metadata()).format, "webp");
    assert.ok(Number.parseInt(thumb.color.slice(5, 7), 16) > 0xb0, `${thumb.color} is mostly blue`);
    assert.ok(thumb.preview, "the frame doubles as the video's poster");
    assert.deepEqual([thumb.width, thumb.height], [320, 240]);
  });
});
