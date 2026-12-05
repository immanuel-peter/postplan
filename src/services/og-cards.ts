import type { S3Client } from "@aws-sdk/client-s3";
import type { FastifyBaseLogger } from "fastify";
import {
  deleteObject,
  getBytes,
  isMissingObject,
  listObjectKeys,
  ogCardDraftPrefix,
  ogCardVersionPrefix,
  putBytes,
} from "../lib/s3.js";

export type CardStore = {
  s3: S3Client;
  bucket: string;
  log: FastifyBaseLogger;
};

/** A stored card, or undefined when there is none or Garage cannot be read (the caller renders instead). */
export async function loadStoredCard(store: CardStore, objectKey: string): Promise<Buffer | undefined> {
  try {
    return await getBytes({ client: store.s3, bucket: store.bucket, objectKey });
  } catch (error) {
    if (!isMissingObject(error)) {
      store.log.warn({ err: error, objectKey }, "og card read failed");
    }
    return undefined;
  }
}

/** Stores a fresh card and, in the background, drops the cards it replaces for that Version. */
export async function storeCard(store: CardStore, draftId: string, version: number, objectKey: string, png: Buffer): Promise<void> {
  try {
    await putBytes({ client: store.s3, bucket: store.bucket, objectKey, bytes: png, contentType: "image/png" });
  } catch (error) {
    store.log.warn({ err: error, objectKey }, "og card write failed");
    return;
  }
  void removeCards(store, ogCardVersionPrefix(draftId, version), objectKey);
}

export function purgeDraftCards(store: CardStore, draftId: string): Promise<void> {
  return removeCards(store, ogCardDraftPrefix(draftId), null);
}

async function removeCards(store: CardStore, prefix: string, keep: string | null): Promise<void> {
  try {
    const keys = await listObjectKeys({ client: store.s3, bucket: store.bucket, prefix });
    await Promise.all(
      keys.filter((key) => key !== keep).map((objectKey) => deleteObject({ client: store.s3, bucket: store.bucket, objectKey })),
    );
  } catch (error) {
    store.log.warn({ err: error, prefix }, "og card cleanup failed");
  }
}
