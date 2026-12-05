import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AppDeps } from "../app.js";
import {
  CURRENT_CACHE_CONTROL,
  IMMUTABLE_CACHE_CONTROL,
  documentEtag,
  draftCsp,
} from "../lib/csp.js";
import { sendError } from "../lib/errors.js";
import { sha256Hex } from "../lib/hash.js";
import { ByteLru } from "../lib/byte-lru.js";
import { assetOrigin } from "../lib/host.js";
import { addLinkPreview, previewFingerprint, previewText } from "../lib/link-preview.js";
import { OG_CARD_REVISION, renderOgCard } from "../lib/og-card.js";
import { getHtml, ogCardObjectKey } from "../lib/s3.js";
import { draftStatusBySlug, getVersionForPublic } from "../services/drafts.js";
import { loadStoredCard, storeCard } from "../services/og-cards.js";
import { matchesEtag, parseVersionNumber } from "../lib/request.js";

const HTML_TYPE = "text/html; charset=utf-8";
const CARD_CACHE_SIZE = 64;
const RENDERED_CACHE_BYTES = 128 * 1024 * 1024;

type VersionParams = {
  n: string;
};

type DownloadQuery = {
  download?: unknown;
};

function draftHostConstraint(baseDomain: string): RegExp {
  const escaped = baseDomain.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^(?!assets\\.)[^./]+\\.${escaped}(?::\\d+)?$`, "i");
}

function draftSlug(hostKind: FastifyRequest["hostKind"]): string | null {
  switch (hostKind.kind) {
    case "draft":
      return hostKind.slug;
    case "apex":
    case "assets":
    case "local":
    case "reject":
      return null;
    default: {
      const _exhaustive: never = hostKind;
      return _exhaustive;
    }
  }
}

function sendNotFound(request: FastifyRequest, reply: FastifyReply): FastifyReply {
  return sendError(request, reply, 404);
}

/** A slug that once served a Draft says so (410), instead of looking like a typo (404). */
async function sendMissing(request: FastifyRequest, reply: FastifyReply, deps: AppDeps, slug: string): Promise<void> {
  const status = await draftStatusBySlug(deps.db, slug);
  sendError(request, reply, status === "deleted" ? 410 : 404);
}

function applyDocumentHeaders(
  reply: FastifyReply,
  etag: string,
  cacheControl: string,
  vary: boolean,
  contentSecurityPolicy: string,
): void {
  reply
    .header("Content-Security-Policy", contentSecurityPolicy)
    .header("X-Frame-Options", "DENY")
    .header("Cross-Origin-Opener-Policy", "same-origin")
    .header("ETag", etag)
    .header("Cache-Control", cacheControl);
  if (vary) {
    reply.header("Vary", "Accept-Encoding");
  }
}

async function servePublicHtml(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: AppDeps,
  slug: string,
  rendered: ByteLru,
  versionNumber: number | undefined,
  contentSecurityPolicy: string,
): Promise<void> {
  const found = await getVersionForPublic(deps.db, slug, versionNumber);
  if (found === null) {
    await sendMissing(request, reply, deps, slug);
    return;
  }

  const download = (request.query as DownloadQuery).download === "1";
  const etag = download
    ? `"${found.version.contentSha256}.download"`
    : documentEtag(
        versionNumber === undefined ? `${found.draft.id}-${found.draft.currentVersion}` : found.version.contentSha256,
        previewFingerprint(found.draft),
      );
  const cacheControl = versionNumber === undefined ? CURRENT_CACHE_CONTROL : IMMUTABLE_CACHE_CONTROL;
  const vary = versionNumber === undefined;

  applyDocumentHeaders(reply, etag, cacheControl, vary, contentSecurityPolicy);
  if (download) {
    reply.header("Content-Disposition", `attachment; filename="${slug}-v${found.version.versionNumber}.html"`);
  }
  if (matchesEtag(request.headers["if-none-match"], etag)) {
    reply.code(304).send();
    return;
  }

  const pageUrl = deps.urls.publicUrl(slug, versionNumber);
  const cacheKey = `${etag} ${pageUrl}`;
  const cached = download ? undefined : rendered.get(cacheKey);
  if (cached !== undefined) {
    reply.code(200).type(HTML_TYPE).send(cached);
    return;
  }

  const bytes = await getHtml({
    client: deps.s3,
    bucket: deps.config.s3Bucket,
    objectKey: found.version.objectKey,
  });
  if (download) {
    reply.code(200).type(HTML_TYPE).send(bytes);
    return;
  }
  const html = Buffer.from(
    addLinkPreview(bytes.toString("utf8"), {
      title: found.draft.title,
      description: found.draft.description,
      pageUrl,
      imageUrl: new URL(versionNumber === undefined ? "/og.png" : `/v/${versionNumber}/og.png`, pageUrl).href,
    }),
    "utf8",
  );
  rendered.set(cacheKey, html);
  reply.code(200).type(HTML_TYPE).send(html);
}

async function serveCard(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: AppDeps,
  cards: Map<string, Buffer>,
  slug: string,
  versionNumber: number | undefined,
): Promise<void> {
  const found = await getVersionForPublic(deps.db, slug, versionNumber);
  if (found === null) {
    await sendMissing(request, reply, deps, slug);
    return;
  }
  const { draft, version } = found;
  const fingerprint = sha256Hex(
    Buffer.from(
      JSON.stringify([OG_CARD_REVISION, draft.id, version.versionNumber, version.contentSha256, draft.title, draft.description, deps.config.baseDomain]),
    ),
  );
  const etag = `"og-${fingerprint.slice(0, 24)}"`;
  reply
    .header("ETag", etag)
    .header("Cache-Control", CURRENT_CACHE_CONTROL)
    .header("X-Content-Type-Options", "nosniff");
  if (matchesEtag(request.headers["if-none-match"], etag)) {
    reply.code(304).send();
    return;
  }

  let png = cards.get(etag);
  if (png === undefined) {
    const store = { s3: deps.s3, bucket: deps.config.s3Bucket, log: request.log };
    const objectKey = ogCardObjectKey(draft.id, version.versionNumber, fingerprint.slice(0, 24));
    png = await loadStoredCard(store, objectKey);
    if (png === undefined) {
      const needsDocument = !draft.title?.trim() || !draft.description?.trim();
      const html = needsDocument
        ? (await getHtml({ client: deps.s3, bucket: deps.config.s3Bucket, objectKey: version.objectKey })).toString("utf8")
        : null;
      png = await renderOgCard({
        ...previewText(draft, html),
        slug: draft.slug,
        domain: deps.config.baseDomain,
        version: version.versionNumber,
      });
      await storeCard(store, draft.id, version.versionNumber, objectKey, png);
    }
  }
  cards.delete(etag);
  cards.set(etag, png);
  if (cards.size > CARD_CACHE_SIZE) {
    const oldest = cards.keys().next().value;
    if (oldest !== undefined) {
      cards.delete(oldest);
    }
  }
  reply.code(200).type("image/png").send(png);
}

export async function registerPublicRoutes(app: FastifyInstance, deps: AppDeps): Promise<void> {
  const draftHost = draftHostConstraint(deps.config.baseDomain);
  const draftOnly = { constraints: { host: draftHost } };
  const contentSecurityPolicy = draftCsp(
    assetOrigin({
      baseDomain: deps.config.baseDomain,
      port: deps.config.port,
      nodeEnv: deps.config.nodeEnv,
    }),
  );

  const here = dirname(fileURLToPath(import.meta.url));
  const faviconIco = readFileSync(join(here, "..", "public", "favicon-draft.ico"));
  const faviconSvg = readFileSync(join(here, "..", "public", "favicon-draft.svg"));
  const touchIcon = readFileSync(join(here, "..", "public", "apple-touch-icon-draft.png"));

  app.get("/favicon.ico", draftOnly, async (_request, reply) => {
    return reply
      .header("Cache-Control", IMMUTABLE_CACHE_CONTROL)
      .type("image/x-icon")
      .send(faviconIco);
  });
  app.get("/favicon.svg", draftOnly, async (_request, reply) => {
    return reply
      .header("Cache-Control", IMMUTABLE_CACHE_CONTROL)
      .type("image/svg+xml")
      .send(faviconSvg);
  });
  app.get("/apple-touch-icon.png", draftOnly, async (_request, reply) => {
    return reply
      .header("Cache-Control", IMMUTABLE_CACHE_CONTROL)
      .type("image/png")
      .send(touchIcon);
  });

  const cards = new Map<string, Buffer>();
  const rendered = new ByteLru(RENDERED_CACHE_BYTES);

  app.get("/og.png", draftOnly, async (request, reply) => {
    const slug = draftSlug(request.hostKind);
    if (slug === null) {
      return;
    }
    await serveCard(request, reply, deps, cards, slug, undefined);
  });

  app.get<{ Params: VersionParams }>("/v/:n/og.png", draftOnly, async (request, reply) => {
    const slug = draftSlug(request.hostKind);
    if (slug === null) {
      return;
    }
    const versionNumber = parseVersionNumber(request.params.n);
    if (versionNumber === null) {
      sendNotFound(request, reply);
      return;
    }
    await serveCard(request, reply, deps, cards, slug, versionNumber);
  });

  app.get("/", draftOnly, async (request, reply) => {
    const slug = draftSlug(request.hostKind);
    if (slug === null) {
      return;
    }
    await servePublicHtml(request, reply, deps, slug, rendered, undefined, contentSecurityPolicy);
  });

  app.get<{ Params: VersionParams }>("/v/:n", draftOnly, async (request, reply) => {
    const slug = draftSlug(request.hostKind);
    if (slug === null) {
      return;
    }
    const versionNumber = parseVersionNumber(request.params.n);
    if (versionNumber === null) {
      sendNotFound(request, reply);
      return;
    }
    await servePublicHtml(request, reply, deps, slug, rendered, versionNumber, contentSecurityPolicy);
  });

  app.all("/*", draftOnly, async (request, reply) => {
    sendNotFound(request, reply);
  });
}
