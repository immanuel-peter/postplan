import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { assetViewerCsp, renderAssetViewer, viewerMediaKind } from "../../src/lib/asset-viewer.js";

describe("asset viewer", () => {
  it("classifies image, video, and audio MIME types only", () => {
    assert.equal(viewerMediaKind("image/png"), "image");
    assert.equal(viewerMediaKind("image/svg+xml; charset=utf-8"), "image");
    assert.equal(viewerMediaKind("VIDEO/MP4"), "video");
    assert.equal(viewerMediaKind("audio/mpeg"), "audio");
    assert.equal(viewerMediaKind("application/pdf"), null);
    assert.equal(viewerMediaKind("text/csv"), null);
    assert.equal(viewerMediaKind("application/octet-stream"), null);
  });

  it("renders a full-viewport image viewer with Raw, Download, OG tags, and a CSP-hashed script", () => {
    const html = renderAssetViewer({
      kind: "image",
      filename: 'chart "Q4" <final>.png',
      description: 'Layer "4" & friends',
      contentType: "image/png",
      byteSize: 348160,
      width: 1440,
      height: 960,
      rawPath: "/01TEST.png",
      downloadPath: "/01TEST.png?download=1",
      posterPath: "/previews/01TEST.webp",
      publicUrl: "https://assets.postplan.test/01TEST.png",
      viewUrl: "https://assets.postplan.test/view/01TEST",
    });

    assert.match(html, /<body class="viewer is-image">/);
    assert.match(html, /\.stage-image\{[^}]*grid-template:minmax\(0,1fr\)\/minmax\(0,1fr\)/);
    assert.match(html, /\.viewer-img\{[^}]*min-width:0;min-height:0/);
    assert.match(html, /<span class="bar-name" title="chart &quot;Q4&quot; &lt;final&gt;\.png">chart &quot;Q4&quot; &lt;final&gt;\.png<\/span>/);
    assert.match(html, /<span class="bar-meta">1440×960 · 340 KB<\/span>/);
    assert.match(html, /<a class="btn" href="\/01TEST\.png">[\s\S]*?<span>Raw<\/span><\/a>/);
    assert.match(html, /<a class="btn btn-primary" href="\/01TEST\.png\?download=1" download="chart &quot;Q4&quot; &lt;final&gt;\.png">[\s\S]*?<span>Download<\/span><\/a>/);
    assert.match(html, /<img class="viewer-img" id="viewer-img" src="\/01TEST\.png" alt="Layer &quot;4&quot; &amp; friends" width="1440" height="960"/);
    assert.match(html, /<meta property="og:image" content="https:\/\/assets\.postplan\.test\/01TEST\.png">/);
    assert.match(html, /<meta name="twitter:card" content="summary_large_image">/);
    assert.doesNotMatch(html, /<final>/);

    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
    assert.ok(scriptMatch?.[1], "image viewer includes zoom script");
    const hash = createHash("sha256").update(scriptMatch[1]).digest("base64");
    const csp = assetViewerCsp("image");
    assert.ok(csp.includes(`script-src 'sha256-${hash}'`), "CSP hash matches inline script");
    assert.ok(csp.includes("frame-ancestors 'none'"));
  });

  it("renders video and audio viewers without inline scripts", () => {
    const video = renderAssetViewer({
      kind: "video",
      filename: "demo.mp4",
      description: "Walkthrough clip",
      contentType: "video/mp4",
      byteSize: 5 * 1024 * 1024,
      width: 1920,
      height: 1080,
      rawPath: "/01VID.mp4",
      downloadPath: "/01VID.mp4?download=1",
      posterPath: "/previews/01VID.webp",
      publicUrl: "https://assets.postplan.test/01VID.mp4",
      viewUrl: "https://assets.postplan.test/view/01VID",
    });
    assert.match(video, /<body class="viewer is-video">/);
    assert.match(video, /<video class="viewer-video" src="\/01VID\.mp4" poster="\/previews\/01VID\.webp" controls playsinline preload="metadata"><\/video>/);
    assert.match(video, /<p class="caption">Walkthrough clip<\/p>/);
    assert.doesNotMatch(video, /<script/);
    assert.doesNotMatch(assetViewerCsp("video"), /script-src/);

    const audio = renderAssetViewer({
      kind: "audio",
      filename: "standup.mp3",
      description: "Morning sync",
      contentType: "audio/mpeg",
      byteSize: 1024 * 1024,
      width: null,
      height: null,
      rawPath: "/01AUD.mp3",
      downloadPath: "/01AUD.mp3?download=1",
      posterPath: null,
      publicUrl: "https://assets.postplan.test/01AUD.mp3",
      viewUrl: "https://assets.postplan.test/view/01AUD",
    });
    assert.match(audio, /<body class="viewer is-audio">/);
    assert.match(audio, /<h1 class="audio-title">standup\.mp3<\/h1>/);
    assert.match(audio, /<p class="audio-desc">Morning sync<\/p>/);
    assert.match(audio, /<p class="audio-meta">audio\/mpeg · 1\.0 MB<\/p>/);
    assert.match(audio, /<audio class="viewer-audio" src="\/01AUD\.mp3" controls preload="metadata"><\/audio>/);
    assert.doesNotMatch(audio, /<script/);
    assert.doesNotMatch(assetViewerCsp("audio"), /script-src/);
  });
});
