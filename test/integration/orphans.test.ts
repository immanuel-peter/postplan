import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { DeleteObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { orphanObjects } from "../../src/db/schema.js";
import { cleanupOrphans, recordOrphan } from "../../src/services/orphans.js";
import { skipWithoutDb, startTestApp, type TestApp } from "../helpers/app.js";

describe("orphan cleanup", { skip: skipWithoutDb }, () => {
  let t: TestApp;

  before(async () => {
    t = await startTestApp();
  });
  after(async () => {
    await t?.close();
  });

  async function seedOrphan(objectKey: string, ageMs: number): Promise<void> {
    await t.s3.send(
      new PutObjectCommand({
        Bucket: t.config.s3Bucket,
        Key: objectKey,
        Body: Buffer.from("orphan"),
        ContentType: "text/plain",
      }),
    );
    await t.db.insert(orphanObjects).values({
      objectKey,
      createdAt: new Date(Date.now() - ageMs),
    });
  }

  it("removes expired orphans while leaving fresh ones intact", async () => {
    const expiredKey = "drafts/expired/versions/1.html";
    const freshKey = "drafts/fresh/versions/1.html";
    await seedOrphan(expiredKey, 25 * 60 * 60 * 1000);
    await seedOrphan(freshKey, 60 * 60 * 1000);
    await recordOrphan(t.db, freshKey);

    await cleanupOrphans({ db: t.db, s3: t.s3.asClient(), bucket: t.config.s3Bucket });

    assert.equal(t.s3.has(t.config.s3Bucket, expiredKey), false);
    assert.equal(t.s3.has(t.config.s3Bucket, freshKey), true);
    const remaining = (await t.db.select().from(orphanObjects)).map((row) => row.objectKey);
    assert.deepEqual(remaining, [freshKey]);
  });

  it("keeps orphan rows whose S3 delete failed so a later sweep retries them", async () => {
    const failKey = "drafts/fail-first/versions/1.html";
    const okKey = "drafts/succeed-second/versions/1.html";
    await seedOrphan(failKey, 25 * 60 * 60 * 1000);
    await seedOrphan(okKey, 25 * 60 * 60 * 1000);

    const originalSend = t.s3.send.bind(t.s3);
    let failOnce = true;
    t.s3.send = async (command: unknown) => {
      if (failOnce && command instanceof DeleteObjectCommand && command.input.Key === failKey) {
        throw new Error("transient s3 delete failure");
      }
      return originalSend(command);
    };

    try {
      await cleanupOrphans({ db: t.db, s3: t.s3.asClient(), bucket: t.config.s3Bucket });

      assert.equal(t.s3.has(t.config.s3Bucket, okKey), false, "succeeded orphan is deleted from S3");
      assert.equal(t.s3.has(t.config.s3Bucket, failKey), true, "failed orphan remains in S3");
      const remainingAfterFailure = (await t.db.select().from(orphanObjects)).map((row) => row.objectKey);
      assert.ok(remainingAfterFailure.includes(failKey), "failed orphan row must stay in Postgres for retry");
      assert.ok(!remainingAfterFailure.includes(okKey), "succeeded orphan row is removed from Postgres");

      failOnce = false;
      await cleanupOrphans({ db: t.db, s3: t.s3.asClient(), bucket: t.config.s3Bucket });

      assert.equal(t.s3.has(t.config.s3Bucket, failKey), false, "failed orphan is deleted on retry");
      const remainingAfterRetry = (await t.db.select().from(orphanObjects)).map((row) => row.objectKey);
      assert.ok(!remainingAfterRetry.includes(failKey));
    } finally {
      t.s3.send = originalSend;
    }
  });
});
