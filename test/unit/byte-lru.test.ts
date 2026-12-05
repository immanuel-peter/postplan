import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ByteLru } from "../../src/lib/byte-lru.js";

const bytes = (n: number) => Buffer.alloc(n);

describe("ByteLru", () => {
  it("evicts least-recently-used entries to stay within the byte budget", () => {
    const cache = new ByteLru(10);
    cache.set("a", bytes(4));
    cache.set("b", bytes(4));
    assert.ok(cache.get("a"));
    cache.set("c", bytes(4));
    assert.equal(cache.get("b"), undefined, "b was least recently used");
    assert.ok(cache.get("a"));
    assert.ok(cache.get("c"));
    assert.equal(cache.bytes, 8);
    assert.equal(cache.size, 2);
  });

  it("evicts as many entries as a large insert needs", () => {
    const cache = new ByteLru(10);
    cache.set("a", bytes(3));
    cache.set("b", bytes(3));
    cache.set("c", bytes(3));
    cache.set("d", bytes(9));
    assert.equal(cache.size, 1);
    assert.equal(cache.bytes, 9);
  });

  it("skips values larger than the whole budget and keeps the rest", () => {
    const cache = new ByteLru(10);
    cache.set("a", bytes(5));
    cache.set("big", bytes(11));
    assert.equal(cache.get("big"), undefined);
    assert.ok(cache.get("a"));
    assert.equal(cache.bytes, 5);
  });

  it("replacing a key accounts for the old value's bytes", () => {
    const cache = new ByteLru(10);
    cache.set("a", bytes(6));
    cache.set("a", bytes(2));
    assert.equal(cache.bytes, 2);
    assert.equal(cache.size, 1);
  });
});
