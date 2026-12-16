import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { AppDeps } from "../app.js";
import { assetViewerCsp, renderAssetViewer, viewerMediaKind } from "../lib/asset-viewer.js";
import {
  ASSET_DOCUMENT_CSP,
  CURRENT_CACHE_CONTROL,
  IMMUTABLE_CACHE_CONTROL,
  RENDITION_CACHE_CONTROL,
} from "../lib/csp.js";
import { sendError } from "../lib/errors.js";
import { sha256Hex } from "../lib/hash.js";
import { assetsHostConstraint } from "../lib/host.js";
import { getObjectStream } from "../lib/s3.js";
import type { AssetRecord } from "../services/assets.js";
import { extensionOf, getAsset, parseAssetPath } from "../services/assets.js";
import { THUMB_CONTENT_TYPE } from "../lib/thumbnails.js";
import { isServiceError } from "../services/types.js";
import { matchesEtag } from "../lib/request.js";

type AssetParams = {
  id: string;
};

type AssetQuery = {
  download?: unknown;
};

type Disposition = "inline" | "attachment";

function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function contentDisposition(filename: string | null, disposition: Disposition): string {
  const original = filename && filename.length > 0 ? filename : "file";
  let ascii = "";
  let hasNonAscii = false;
  for (const char of original) {
    const code = char.codePointAt(0) ?? 0;
    if (char === '"' || char === "\\" || char === "\r" || char === "\n") {
      continue;
    }
    if (code >= 0x20 && code <= 0x7e) {
      ascii += char;
      continue;
    }
    if (code > 0x7e) {
      hasNonAscii = true;
    }
    ascii += "_";
  }
  if (ascii.length === 0) {
    ascii = "file";
  }
  if (!hasNonAscii) {
    return `${disposition}; filename="${ascii}"`;
  }
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encodeRfc5987(original)}`;
}

function parseRangeHeader(
  header: string | string[] | undefined,
  byteSize: number,
): { start: number; end: number } | "unsatisfiable" | null {
  if (header === undefined) {
    return null;
  }
  const value = (Array.isArray(header) ? header.join(",") : header).trim();
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match) {
    return "unsatisfiable";
  }
  const startText = match[1] ?? "";
  const endText = match[2] ?? "";
  if (startText === "" && endText === "") {
    return "unsatisfiable";
  }
  if (startText === "") {
    const suffix = Number.parseInt(endText, 10);
    if (!Number.isSafeInteger(suffix) || suffix <= 0 || byteSize <= 0) {
      return "unsatisfiable";
    }
    if (suffix >= byteSize) {
      return { start: 0, end: byteSize - 1 };
    }
    return { start: byteSize - suffix, end: byteSize - 1 };
  }
  const start = Number.parseInt(startText, 10);
  if (!Number.isSafeInteger(start) || start < 0 || start >= byteSize) {
    return "unsatisfiable";
  }
  if (endText === "") {
    return { start, end: byteSize - 1 };
  }
  const end = Number.parseInt(endText, 10);
  if (!Number.isSafeInteger(end) || end < start) {
    return "unsatisfiable";
  }
  return { start, end: Math.min(end, byteSize - 1) };
}

function applyAssetHeaders(
  reply: FastifyReply,
  record: AssetRecord,
  etag: string,
  contentLength: number,
  disposition: Disposition,
): void {
  reply
    .header("Content-Type", record.contentType)
    .header("Content-Length", String(contentLength))
    .header("Content-Disposition", contentDisposition(record.filename, disposition))
    .header("Cache-Control", RENDITION_CACHE_CONTROL)
    .header("ETag", etag)
    .header("Accept-Ranges", "bytes")
    .header("Access-Control-Allow-Origin", "*")
    .header("Cross-Origin-Resource-Policy", "cross-origin")
    .header("Timing-Allow-Origin", "*")
    .header("X-Content-Type-Options", "nosniff")
    .header("Content-Security-Policy", ASSET_DOCUMENT_CSP);
}

export async function registerAssetPublicRoutes(app: FastifyInstance, deps: AppDeps): Promise<void> {
  const assetsHost = assetsHostConstraint(deps.config.baseDomain);
  const assetsOnly = { constraints: { host: assetsHost } };

  const here = dirname(fileURLToPath(import.meta.url));
  const icons: Array<[string, string, Buffer]> = [
    ["/favicon.ico", "image/x-icon", readFileSync(join(here, "..", "public", "favicon-asset.ico"))],
    ["/favicon.svg", "image/svg+xml", readFileSync(join(here, "..", "public", "favicon-asset.svg"))],
    ["/apple-touch-icon.png", "image/png", readFileSync(join(here, "..", "public", "apple-touch-icon-asset.png"))],
  ];
  for (const [path, type, body] of icons) {
    app.get(path, assetsOnly, async (_request, reply) => {
      return reply.header("Cache-Control", IMMUTABLE_CACHE_CONTROL).type(type).send(body);
    });
  }

  const renditions = [
    ["/thumbs/:file", "thumb", (record: AssetRecord) => record.thumbKey],
    ["/previews/:file", "preview", (record: AssetRecord) => record.previewKey],
  ] as const;
  for (const [path, name, keyOf] of renditions) {
    app.get<{ Params: { file: string } }>(path, assetsOnly, async (request, reply) => {
      const match = /^([A-Za-z0-9]+)\.webp$/.exec(request.params.file);
      const record = match ? await getAsset(deps.db, match[1] ?? "") : null;
      const objectKey = record === null || isServiceError(record) ? null : keyOf(record);
      if (record === null || isServiceError(record) || objectKey === null) {
        sendError(request, reply, 404);
        return;
      }
      const etag = `"${name}-${record.sha256}"`;
      reply
        .header("ETag", etag)
        .header("Cache-Control", RENDITION_CACHE_CONTROL)
        .header("Cross-Origin-Resource-Policy", "cross-origin")
        .header("X-Content-Type-Options", "nosniff");
      if (matchesEtag(request.headers["if-none-match"], etag)) {
        return reply.code(304).send();
      }
      const result = await getObjectStream({ client: deps.s3, bucket: deps.config.s3Bucket, objectKey });
      return reply
        .header("Content-Type", THUMB_CONTENT_TYPE)
        .header("Content-Length", String(result.contentLength))
        .code(200)
        .send(result.body);
    });
  }

  app.get<{ Params: AssetParams }>("/view/:id", assetsOnly, async (request, reply) => {
    if (request.hostKind.kind !== "assets") {
      sendError(request, reply, 404);
      return;
    }
    const id = parseAssetPath(request.params.id);
    if (id === "") {
      sendError(request, reply, 404);
      return;
    }
    const record = await getAsset(deps.db, id);
    if (isServiceError(record)) {
      sendError(request, reply, 404);
      return;
    }

    const ext = extensionOf(record.filename);
    const rawPath = `/${record.id}${ext ? `.${ext}` : ""}`;
    const mediaKind = viewerMediaKind(record.contentType);
    if (mediaKind === null) {
      return reply.header("Cache-Control", CURRENT_CACHE_CONTROL).redirect(rawPath);
    }

    const filename = record.filename?.trim() || "unnamed";
    const html = renderAssetViewer({
      kind: mediaKind,
      filename,
      description: record.description,
      contentType: record.contentType,
      byteSize: record.byteSize,
      width: record.width,
      height: record.height,
      rawPath,
      downloadPath: `${rawPath}?download=1`,
      posterPath: record.previewKey ? `/previews/${record.id}.webp` : null,
      publicUrl: deps.assetUrls.publicUrl(record.id, record.filename),
      viewUrl: deps.assetUrls.viewUrl(record.id),
    });
    const etag = `"view-${sha256Hex(Buffer.from(html)).slice(0, 16)}"`;
    if (matchesEtag(request.headers["if-none-match"], etag)) {
      reply.header("ETag", etag).header("Cache-Control", CURRENT_CACHE_CONTROL).code(304).send();
      return;
    }
    return reply
      .code(200)
      .header("ETag", etag)
      .header("Cache-Control", CURRENT_CACHE_CONTROL)
      .header("Content-Security-Policy", assetViewerCsp(mediaKind))
      .header("X-Content-Type-Options", "nosniff")
      .header("X-Frame-Options", "DENY")
      .type("text/html; charset=utf-8")
      .send(html);
  });

  app.get<{ Params: AssetParams; Querystring: AssetQuery }>("/:id", assetsOnly, async (request, reply) => {
    if (request.hostKind.kind !== "assets") {
      sendError(request, reply, 404);
      return;
    }
    const id = parseAssetPath(request.params.id);
    if (id === "") {
      sendError(request, reply, 404);
      return;
    }
    const record = await getAsset(deps.db, id);
    if (isServiceError(record)) {
      sendError(request, reply, 404);
      return;
    }

    const disposition: Disposition = request.query.download === "1" ? "attachment" : "inline";
    const etag = `"${record.sha256}"`;
    if (matchesEtag(request.headers["if-none-match"], etag)) {
      reply.header("ETag", etag).header("Cache-Control", RENDITION_CACHE_CONTROL).code(304).send();
      return;
    }

    const range = parseRangeHeader(request.headers.range, record.byteSize);
    if (range === "unsatisfiable") {
      reply
        .header("Content-Range", `bytes */${record.byteSize}`)
        .code(416)
        .type("text/plain")
        .send("range not satisfiable");
      return;
    }
    if (range === null) {
      const result = await getObjectStream({
        client: deps.s3,
        bucket: deps.config.s3Bucket,
        objectKey: record.objectKey,
      });
      applyAssetHeaders(reply, record, etag, result.contentLength, disposition);
      return reply.code(200).send(result.body);
    }
    const result = await getObjectStream({
      client: deps.s3,
      bucket: deps.config.s3Bucket,
      objectKey: record.objectKey,
      range: `bytes=${range.start}-${range.end}`,
    });
    applyAssetHeaders(reply, record, etag, result.contentLength, disposition);
    reply.header("Content-Range", `bytes ${range.start}-${range.end}/${record.byteSize}`);
    return reply.code(206).send(result.body);
  });

  app.all("/*", assetsOnly, async (request, reply) => {
    sendError(request, reply, 404);
  });
}
