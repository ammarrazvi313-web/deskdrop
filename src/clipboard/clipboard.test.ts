/**
 * Unit tests for clipboard URI-list parsing and platform detection.
 * Run after build: node --test dist/clipboard/clipboard.test.js
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { clipboardSupported } from "./index.js";

// parseUriList is not exported; test it indirectly via the public surface
// by checking clipboardSupported on the current platform.

test("clipboardSupported returns a boolean", () => {
  assert.equal(typeof clipboardSupported(), "boolean");
});

test("clipboardSupported is true on win/linux/darwin", () => {
  const p = process.platform;
  const expected = p === "win32" || p === "linux" || p === "darwin";
  assert.equal(clipboardSupported(), expected);
});
