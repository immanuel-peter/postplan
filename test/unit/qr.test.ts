import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderQrSvg } from "../../src/lib/qr.js";

describe("renderQrSvg", () => {
  it("renders a self-contained SVG with a white quiet zone and dark path", () => {
    const svg = renderQrSvg("https://preview.postplan.example/unlock/handoff/abc123def456");
    assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 (\d+) \1"/);
    assert.match(svg, /role="img" aria-label="QR code for one-time sign-in link"/);
    assert.match(svg, /<rect width="\d+" height="\d+" fill="#ffffff"\/>/);
    assert.match(svg, /<path d="M4 4h7v1h-7z[^"]+" fill="#161513"\/>/);
    assert.match(svg, /<\/svg>$/);
  });

  it("produces different patterns for different URLs", () => {
    const a = renderQrSvg("https://postplan.example/unlock/handoff/token-a");
    const b = renderQrSvg("https://postplan.example/unlock/handoff/token-b");
    assert.notEqual(a, b);
  });
});
