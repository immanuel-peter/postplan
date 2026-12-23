import { and, asc, count, desc, eq, gt, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import type { S3Client } from "@aws-sdk/client-s3";
import type { Database } from "../db/client.js";
import { assets } from "../db/schema.js";
import { sha256Hex } from "../lib/hash.js";
import { assetOrigin, localAssetUrl, publicAssetUrl } from "../lib/host.js";
import { newId } from "../lib/ids.js";
import { searchConditions } from "../lib/search.js";
import { assetObjectKey, deleteObject, getBytes, previewObjectKey, putBytes, thumbObjectKey } from "../lib/s3.js";
import { canThumbnail, makeRenditions, THUMB_CONTENT_TYPE } from "../lib/thumbnails.js";
import { recordOrphan } from "./orphans.js";
import type { ServiceError } from "./types.js";

export const MAX_ASSET_BYTES = 100 * 1024 * 1024;
export const MAX_ASSET_DESCRIPTION = 2000;
export const MAX_ASSET_FILENAME = 255;

export type AssetRecord = {
  id: string;
  contentType: string;
  byteSize: number;
  sha256: string;
  objectKey: string;
  filename: string | null;
  description: string | null;
  thumbKey: string | null;
  thumbColor: string | null;
  thumbFailedAt: Date | null;
  previewKey: string | null;
  width: number | null;
  height: number | null;
  createdAt: Date;
};

export type AssetResponse = {
  id: string;
  url: string;
  contentType: string;
  byteSize: number;
  sha256: string;
  filename: string | null;
  description: string | null;
  createdAt: string;
};

export type AssetUrls = {
  publicUrl: (id: string, filename?: string | null | undefined) => string;
  thumbUrl: (id: string) => string;
  previewUrl: (id: string) => string;
  viewUrl: (id: string) => string;
};

const EXTENSION_CONTENT_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mp3: "audio/mpeg",
  pdf: "application/pdf",
  zip: "application/zip",
  json: "application/json",
  csv: "text/csv",
  txt: "text/plain",
  css: "text/css",
};

const BLOCKED_CONTENT_TYPES = new Set([
  "text/html",
  "application/xhtml+xml",
  "text/javascript",
  "application/javascript",
  "application/x-javascript",
]);

const BLOCKED_EXTENSIONS = new Set(["html", "htm", "js", "mjs", "cjs", "xhtml"]);

function executableWebContentError(
  contentType: string,
  filename: string | null,
): ServiceError | null {
  const base = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  const ext = extensionOf(filename);
  if (BLOCKED_CONTENT_TYPES.has(base) || (ext !== undefined && BLOCKED_EXTENSIONS.has(ext))) {
    return {
      kind: "validation",
      title: "Invalid asset",
      detail: "HTML and JavaScript files are not allowed",
    };
  }
  return null;
}

export function extensionOf(filename: string | null): string | undefined {
  if (!filename) {
    return undefined;
  }
  const dot = filename.lastIndexOf(".");
  if (dot <= 0 || dot === filename.length - 1) {
    return undefined;
  }
  const ext = filename.slice(dot + 1).toLowerCase();
  return /^[a-z0-9]{1,8}$/.test(ext) ? ext : undefined;
}

/** The public URL's extension as the filename spells it (".PNG"), or "" when the URL has none. Renames keep it. */
export function lockedExtension(filename: string | null): string {
  const ext = extensionOf(filename);
  return filename === null || ext === undefined ? "" : filename.slice(-(ext.length + 1));
}

/** The filename for a new stem, whether or not the user typed the extension again. */
export function filenameFromStem(current: string | null, stem: string): string {
  const locked = lockedExtension(current);
  return stem.toLowerCase().endsWith(locked.toLowerCase()) ? stem : `${stem}${locked}`;
}

export function assetUrls(input: { baseDomain: string; port: number; nodeEnv: string }): AssetUrls {
  const origin = assetOrigin(input);
  const thumbUrl = (id: string) => `${origin}/thumbs/${id}.webp`;
  const previewUrl = (id: string) => `${origin}/previews/${id}.webp`;
  const viewUrl = (id: string) => `${origin}/view/${id}`;
  if (input.nodeEnv === "development" || input.baseDomain.endsWith(".localhost")) {
    return {
      publicUrl: (id, filename) => localAssetUrl(input.port, id, extensionOf(filename ?? null)),
      thumbUrl,
      previewUrl,
      viewUrl,
    };
  }
  return {
    publicUrl: (id, filename) => publicAssetUrl(input.baseDomain, id, extensionOf(filename ?? null)),
    thumbUrl,
    previewUrl,
    viewUrl,
  };
}

export function contentTypeForUpload(mimetype: string | undefined, filename: string | null): string {
  if (mimetype) {
    const base = mimetype.split(";")[0]?.trim() ?? "";
    if (/^[^\s/]+\/[^\s;]+$/.test(base) && base.toLowerCase() !== "application/octet-stream") {
      return base;
    }
  }
  const ext = extensionOf(filename);
  if (ext) {
    const guessed = EXTENSION_CONTENT_TYPES[ext];
    if (guessed) {
      return guessed;
    }
  }
  return "application/octet-stream";
}

export function formatBytes(n: number): string {
  if (n < 1024) {
    return `${n} B`;
  }
  const kb = n / 1024;
  if (kb < 1024) {
    return `${Math.round(kb)} KB`;
  }
  const mb = kb / 1024;
  if (mb < 1024) {
    return `${mb.toFixed(1)} MB`;
  }
  return `${(mb / 1024).toFixed(1)} GB`;
}

export function parseAssetPath(raw: string): string {
  const stripped = raw.replace(/^\/+/, "");
  if (!stripped) {
    return "";
  }
  const segment = stripped.split("/")[0] ?? "";
  if (!segment) {
    return "";
  }
  const dot = segment.indexOf(".");
  return dot === -1 ? segment : segment.slice(0, dot);
}

function asAsset(row: typeof assets.$inferSelect): AssetRecord {
  return {
    id: row.id,
    contentType: row.contentType,
    byteSize: row.byteSize,
    sha256: row.sha256,
    objectKey: row.objectKey,
    filename: row.filename,
    description: row.description,
    thumbKey: row.thumbKey,
    thumbColor: row.thumbColor,
    thumbFailedAt: row.thumbFailedAt,
    previewKey: row.previewKey,
    width: row.width,
    height: row.height,
    createdAt: row.createdAt,
  };
}

export function toAssetResponse(record: AssetRecord, urls: AssetUrls): AssetResponse {
  return {
    id: record.id,
    url: urls.publicUrl(record.id, record.filename),
    contentType: record.contentType,
    byteSize: record.byteSize,
    sha256: record.sha256,
    filename: record.filename,
    description: record.description,
    createdAt: record.createdAt.toISOString(),
  };
}

export function normalizeAssetDescription(
  value: unknown,
): string | null | undefined | ServiceError {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (typeof value !== "string") {
    return {
      kind: "validation",
      title: "Invalid asset",
      detail: "description must be a string or null",
    };
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.length > MAX_ASSET_DESCRIPTION) {
    return {
      kind: "validation",
      title: "Invalid asset",
      detail: "description exceeds 2000 characters",
    };
  }
  return trimmed;
}

function normalizeAssetRename(current: string | null, value: string): string | ServiceError {
  const invalid = (detail: string): ServiceError => ({ kind: "validation", title: "Invalid asset", detail });
  const filename = value.trim();
  const locked = lockedExtension(current);
  if (filename === "" || filename.toLowerCase() === locked.toLowerCase()) {
    return invalid("filename can't be empty");
  }
  if (/[/\\\p{Cc}]/u.test(filename)) {
    return invalid("filename can't contain slashes or control characters");
  }
  if (filename.length > MAX_ASSET_FILENAME) {
    return invalid(`filename exceeds ${MAX_ASSET_FILENAME} characters`);
  }
  if (extensionOf(filename) !== extensionOf(current)) {
    return invalid(locked === "" ? "filename can't gain an extension" : `filename must keep its ${locked} extension`);
  }
  return filename;
}

export async function createAsset(input: {
  db: Database;
  s3: S3Client;
  bucket: string;
  urls: AssetUrls;
  bytes: Buffer;
  filename: string | null;
  contentType: string;
  description?: string | null;
}): Promise<AssetRecord | ServiceError> {
  if (input.bytes.byteLength === 0) {
    return { kind: "validation", title: "Invalid asset", detail: "asset file is empty" };
  }
  if (input.bytes.byteLength > MAX_ASSET_BYTES) {
    return {
      kind: "validation",
      title: "Payload too large",
      detail: `asset exceeds ${MAX_ASSET_BYTES} bytes`,
    };
  }

  const blocked = executableWebContentError(input.contentType, input.filename);
  if (blocked) {
    return blocked;
  }

  const now = new Date();
  const id = newId();
  const objectKey = assetObjectKey(id, input.filename);

  await putBytes({
    client: input.s3,
    bucket: input.bucket,
    objectKey,
    bytes: input.bytes,
    contentType: input.contentType,
  });
  const renditions = await storeRenditions({ ...input, id });

  const record: AssetRecord = {
    id,
    contentType: input.contentType,
    byteSize: input.bytes.byteLength,
    sha256: sha256Hex(input.bytes),
    objectKey,
    filename: input.filename,
    description: input.description ?? null,
    ...renditions,
    createdAt: now,
  };

  try {
    await input.db.insert(assets).values(record);
  } catch (error) {
    await recordOrphan(input.db, objectKey);
    for (const key of [record.thumbKey, record.previewKey]) {
      if (key) {
        await recordOrphan(input.db, key);
      }
    }
    throw error;
  }

  return record;
}

type RenditionColumns = Pick<AssetRecord, "thumbKey" | "thumbColor" | "thumbFailedAt" | "previewKey" | "width" | "height">;

/**
 * Best-effort thumbnail and preview as the columns to store. A file that can't be previewed gets
 * `thumbFailedAt` so backfill won't retry it; a failed S3 write leaves everything null to retry later.
 */
async function storeRenditions(input: {
  s3: S3Client;
  bucket: string;
  id: string;
  bytes: Buffer;
  contentType: string;
}): Promise<RenditionColumns> {
  const none: RenditionColumns = { thumbKey: null, thumbColor: null, thumbFailedAt: null, previewKey: null, width: null, height: null };
  if (!canThumbnail(input.contentType)) {
    return none;
  }
  const renditions = await makeRenditions(input.bytes, input.contentType);
  if (!renditions) {
    return { ...none, thumbFailedAt: new Date() };
  }
  const thumbKey = thumbObjectKey(input.id);
  const previewKey = renditions.preview ? previewObjectKey(input.id) : null;
  try {
    await putBytes({ client: input.s3, bucket: input.bucket, objectKey: thumbKey, bytes: renditions.thumb, contentType: THUMB_CONTENT_TYPE });
    if (previewKey && renditions.preview) {
      await putBytes({ client: input.s3, bucket: input.bucket, objectKey: previewKey, bytes: renditions.preview, contentType: THUMB_CONTENT_TYPE });
    }
  } catch {
    return none;
  }
  return { thumbKey, thumbColor: renditions.color, thumbFailedAt: null, previewKey, width: renditions.width, height: renditions.height };
}

/** Generates thumbnails and previews for Assets uploaded before they existed. Returns how many it made. */
export async function backfillThumbnails(input: { db: Database; s3: S3Client; bucket: string }): Promise<number> {
  const missing = and(isNull(assets.thumbFailedAt), or(isNull(assets.thumbKey), isNull(assets.width)));
  const rows = await input.db
    .select({ id: assets.id, objectKey: assets.objectKey, contentType: assets.contentType, thumbKey: assets.thumbKey })
    .from(assets)
    .where(missing)
    .orderBy(desc(assets.createdAt));
  let made = 0;
  for (const row of rows) {
    if (!canThumbnail(row.contentType)) {
      continue;
    }
    let bytes: Buffer;
    try {
      bytes = await getBytes({ client: input.s3, bucket: input.bucket, objectKey: row.objectKey });
    } catch {
      continue;
    }
    const renditions = await storeRenditions({ ...input, id: row.id, bytes, contentType: row.contentType });
    if (renditions.thumbKey === null && renditions.thumbFailedAt === null) {
      continue;
    }
    // A failed preview must not detach a thumbnail made before previews existed.
    const changes = renditions.thumbFailedAt && row.thumbKey ? { thumbFailedAt: renditions.thumbFailedAt } : renditions;
    const updated = await input.db
      .update(assets)
      .set(changes)
      .where(and(eq(assets.id, row.id), missing))
      .returning({ id: assets.id });
    if (updated.length === 0) {
      // Deleted mid-backfill: nothing will ever delete these renditions. (If the row still exists,
      // another backfill already attached the same keys, so they must stay.)
      const [stillThere] = await input.db.select({ id: assets.id }).from(assets).where(eq(assets.id, row.id));
      if (!stillThere) {
        for (const key of [renditions.thumbKey, renditions.previewKey]) {
          if (key) {
            await recordOrphan(input.db, key);
          }
        }
      }
      continue;
    }
    if (renditions.thumbKey) {
      made++;
    }
  }
  return made;
}

export async function getAsset(db: Database, id: string): Promise<AssetRecord | ServiceError> {
  if (!id) {
    return { kind: "not_found", title: "Not found", detail: "asset not found" };
  }
  const [row] = await db.select().from(assets).where(eq(assets.id, id)).limit(1);
  if (!row) {
    return { kind: "not_found", title: "Not found", detail: "asset not found" };
  }
  return asAsset(row);
}

export async function listAssets(input: {
  db: Database;
  limit: number;
  query?: string;
  cursor?: Date;
}): Promise<{ items: AssetRecord[]; nextCursor: string | null }> {
  const conditions: SQL[] = [];
  if (input.cursor) {
    conditions.push(lt(assets.createdAt, input.cursor));
  }
  conditions.push(...searchConditions([assets.filename, assets.description], input.query));

  const rows = await input.db
    .select()
    .from(assets)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(assets.createdAt), desc(assets.id))
    .limit(input.limit + 1);

  const page = rows.slice(0, input.limit);
  const extra = rows[input.limit];
  return {
    items: page.map(asAsset),
    nextCursor: extra ? (page[page.length - 1]?.createdAt.toISOString() ?? null) : null,
  };
}

export type AssetNeighbor = { id: string; filename: string | null; previewKey: string | null };

export type AssetNeighbors = {
  /** 1-based place in the dashboard list, newest first. */
  position: number;
  total: number;
  /** The row above in the list (uploaded after this one), or null for the newest. */
  previous: AssetNeighbor | null;
  /** The row below in the list (uploaded before this one), or null for the oldest. */
  next: AssetNeighbor | null;
};

/**
 * Where an Asset sits in the dashboard list (newest first) and the Assets on either side of it.
 * Ties on `created_at` break by id so the order stays total.
 */
export async function getAssetNeighbors(db: Database, asset: AssetRecord): Promise<AssetNeighbors> {
  const sameTime = eq(assets.createdAt, asset.createdAt);
  const newer = or(gt(assets.createdAt, asset.createdAt), and(sameTime, gt(assets.id, asset.id)));
  const older = or(lt(assets.createdAt, asset.createdAt), and(sameTime, lt(assets.id, asset.id)));
  const pick = { id: assets.id, filename: assets.filename, previewKey: assets.previewKey };

  const [[counts], [previous], [next]] = await Promise.all([
    db
      .select({ total: count(), newer: sql<number>`count(*) filter (where ${newer})`.mapWith(Number) })
      .from(assets),
    db.select(pick).from(assets).where(newer).orderBy(asc(assets.createdAt), asc(assets.id)).limit(1),
    db.select(pick).from(assets).where(older).orderBy(desc(assets.createdAt), desc(assets.id)).limit(1),
  ]);

  return {
    position: (counts?.newer ?? 0) + 1,
    total: counts?.total ?? 1,
    previous: previous ?? null,
    next: next ?? null,
  };
}

export async function patchAsset(input: {
  db: Database;
  id: string;
  filename?: string | undefined;
  description?: string | null | undefined;
}): Promise<AssetRecord | ServiceError> {
  const existing = await getAsset(input.db, input.id);
  if ("kind" in existing) {
    return existing;
  }
  const filename = input.filename === undefined ? undefined : normalizeAssetRename(existing.filename, input.filename);
  if (typeof filename === "object") {
    return filename;
  }
  if (filename === undefined && input.description === undefined) {
    return existing;
  }
  const [updated] = await input.db
    .update(assets)
    .set({ filename, description: input.description })
    .where(eq(assets.id, input.id))
    .returning();
  if (!updated) {
    return { kind: "not_found", title: "Not found", detail: "asset not found" };
  }
  return asAsset(updated);
}

export async function deleteAsset(input: {
  db: Database;
  s3: S3Client;
  bucket: string;
  id: string;
}): Promise<AssetRecord | ServiceError> {
  const existing = await getAsset(input.db, input.id);
  if ("kind" in existing) {
    return existing;
  }
  for (const objectKey of [existing.objectKey, existing.thumbKey, existing.previewKey]) {
    if (!objectKey) {
      continue;
    }
    try {
      await deleteObject({ client: input.s3, bucket: input.bucket, objectKey });
    } catch {
      await recordOrphan(input.db, objectKey);
    }
  }
  await input.db.delete(assets).where(eq(assets.id, input.id));
  return existing;
}
