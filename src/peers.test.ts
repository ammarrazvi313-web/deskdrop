/**
 * Unit tests for peer resolution logic (hostname/IP matching).
 * These test the pure matching behavior without shelling out to tailscale.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

test("peer matching prefers online peer when hostnames collide", () => {
  // Simulate the logic from resolvePeer: matches.find(online) ?? matches[0]
  const peers = [
    { hostName: "LAPTOP", ip: "100.1.1.1", online: false },
    { hostName: "LAPTOP", ip: "100.2.2.2", online: true },
  ];
  const needle = "laptop";
  const matches = peers.filter(
    (p) => p.hostName.toLowerCase() === needle || p.hostName.toLowerCase().startsWith(needle)
  );
  const match = matches.find((p) => p.online) ?? matches[0];
  assert.equal(match.ip, "100.2.2.2");
});

test("peer matching by exact IP", () => {
  const peers = [
    { hostName: "A", ip: "100.1.1.1", online: true },
    { hostName: "B", ip: "100.2.2.2", online: true },
  ];
  const needle = "100.2.2.2";
  const matches = peers.filter((p) => p.ip === needle);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].hostName, "B");
});

test("peer matching by hostname prefix", () => {
  const peers = [{ hostName: "LAPTOP-GR8O4HNL", ip: "100.2.2.2", online: true }];
  const needle = "laptop";
  const matches = peers.filter((p) => p.hostName.toLowerCase().startsWith(needle));
  assert.equal(matches.length, 1);
});
