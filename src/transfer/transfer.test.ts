/**
 * Unit tests for deskdrop pure helpers.
 * Run: node --test dist/transfer/transfer.test.js  (after npm run build)
 * Or with tsx: npx tsx --test src/transfer/transfer.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import * as os from "node:os";
import * as fsp from "node:fs/promises";
import { expandPaths, sendText, DEFAULT_PORT } from "./index.js";

test("DEFAULT_PORT is a high unprivileged port", () => {
  assert.ok(DEFAULT_PORT > 1024 && DEFAULT_PORT < 65535);
});

test("expandPaths expands a single file", async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "deskdrop-test-"));
  const file = path.join(tmp, "hello.txt");
  await fsp.writeFile(file, "hi", "utf8");
  const entries = await expandPaths([file]);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].name, "hello.txt");
  assert.equal(entries[0].size, 2);
  assert.equal(entries[0].isDir, false);
  await fsp.rm(tmp, { recursive: true, force: true });
});

test("expandPaths recursively expands a directory preserving structure", async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "deskdrop-test-"));
  await fsp.mkdir(path.join(tmp, "sub", "deep"), { recursive: true });
  await fsp.writeFile(path.join(tmp, "a.txt"), "a");
  await fsp.writeFile(path.join(tmp, "sub", "b.txt"), "bb");
  await fsp.writeFile(path.join(tmp, "sub", "deep", "c.txt"), "ccc");
  const entries = await expandPaths([tmp]);
  const rels = entries.map((e) => e.relPath.replace(/\\/g, "/")).sort();
  assert.deepEqual(rels, ["a.txt", "sub/b.txt", "sub/deep/c.txt"]);
  await fsp.rm(tmp, { recursive: true, force: true });
});

test("expandPaths returns empty for nonexistent path (throws stat)", async () => {
  await assert.rejects(() => expandPaths(["/nonexistent/definitely-not-here-xyz"]));
});

test("sendText rejects on unreachable peer", async () => {
  const peer = {
    hostName: "nope",
    ip: "127.0.0.1",
    ips: ["127.0.0.1"],
    online: true,
    os: "test",
    self: false,
  };
  // Nothing listening on port 1 — should reject quickly
  await assert.rejects(() => sendText(peer, "hi", 1));
});
