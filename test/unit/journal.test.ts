import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { latestMigrationTag } from "../../src/db/journal.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("migration journal tag", () => {
  it("returns the latest migration tag from drizzle/meta/_journal.json", () => {
    const journal = JSON.parse(
      readFileSync(join(repoRoot, "drizzle", "meta", "_journal.json"), "utf8"),
    ) as { entries: Array<{ tag: string }> };
    const expected = journal.entries.at(-1)?.tag;
    assert.ok(expected);
    assert.equal(latestMigrationTag(), expected);
  });

  it("derives migrationVersion in src/server.ts instead of hardcoding a tag literal", () => {
    const serverSource = readFileSync(join(repoRoot, "src", "server.ts"), "utf8");
    assert.doesNotMatch(
      serverSource,
      /migrationVersion\s*:\s*["'`]/,
      "src/server.ts must derive migrationVersion via latestMigrationTag() from src/db/journal.ts rather than hardcoding a migration tag.",
    );
    assert.match(serverSource, /migrationVersion\s*:\s*latestMigrationTag\(\)/);
  });
});
