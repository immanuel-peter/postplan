import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const journalPath = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "drizzle", "meta", "_journal.json");

type JournalFile = {
  entries: Array<{ tag: string }>;
};

export function latestMigrationTag(path = journalPath): string {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as JournalFile;
  const latest = parsed.entries.at(-1)?.tag;
  if (!latest) {
    throw new Error(`No migration entries found in ${path}`);
  }
  return latest;
}
