/**
 * File transfer protocol over HTTP (on the Tailscale mesh).
 *
 * Wire format (single POST /v1/transfer):
 *   Repeated frames, each:
 *     [4 bytes BE headerLen][headerLen bytes JSON header][file bytes]
 *   header = { "name": string, "path": string, "size": number }
 *
 * The sender streams frames; the receiver reads headers, then reads exactly
 * `size` bytes for each file and writes them to the inbox directory.
 *
 * A manifest request `POST /v1/manifest` is sent first so the receiver can
 * show progress and pre-create directories before data arrives.
 */
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import * as http from "node:http";
import { createHash, randomUUID } from "node:crypto";
import type { Peer } from "../peers.js";

export const DEFAULT_PORT = 47819;

export interface FileEntry {
  /** Absolute path on the sender */
  sourcePath: string;
  /** Relative path (preserves directory structure for dirs) */
  relPath: string;
  /** Display name */
  name: string;
  /** Size in bytes */
  size: number;
  /** Whether this entry is a directory (recursively expanded by sender) */
  isDir: boolean;
}

export interface TransferManifest {
  id: string;
  sender: string;
  startedAt: string;
  files: Array<{
    name: string;
    relPath: string;
    size: number;
    sha256?: string;
  }>;
  totalBytes: number;
}

export interface TransferResult {
  id: string;
  received: number;
  failed: number;
  inboxDir: string;
  errors: string[];
}

/** Expands a list of paths (files and/or dirs) into a flat list of files. */
export async function expandPaths(inputs: string[]): Promise<FileEntry[]> {
  const out: FileEntry[] = [];
  for (const input of inputs) {
    const abs = path.resolve(input);
    const stat = await fsp.stat(abs);
    if (stat.isDirectory()) {
      await walk(abs, abs, out);
    } else {
      out.push({
        sourcePath: abs,
        relPath: path.basename(abs),
        name: path.basename(abs),
        size: stat.size,
        isDir: false,
      });
    }
  }
  return out;
}

async function walk(
  root: string,
  dir: string,
  out: FileEntry[]
): Promise<void> {
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      await walk(root, full, out);
    } else if (e.isFile()) {
      const rel = path.relative(root, full);
      const stat = await fsp.stat(full);
      out.push({
        sourcePath: full,
        relPath: rel,
        name: e.name,
        size: stat.size,
        isDir: false,
      });
    }
  }
}

/** Computes SHA-256 of a file (used for integrity check). */
export async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on("data", (d) => hash.update(d));
    stream.on("end", () => resolve());
    stream.on("error", reject);
  });
  return hash.digest("hex");
}

/**
 * Sends a set of files to a peer's deskdrop server.
 * @param peer target peer
 * @param entries expanded file entries
 * @param port remote port (default DEFAULT_PORT)
 * @param onProgress callback(bytesSent, totalBytes)
 */
export async function sendFiles(
  peer: Peer,
  entries: FileEntry[],
  port: number = DEFAULT_PORT,
  onProgress?: (sent: number, total: number) => void
): Promise<TransferResult> {
  const id = randomUUID();
  const totalBytes = entries.reduce((a, e) => a + e.size, 0);

  // 1. Send manifest
  const manifest: TransferManifest = {
    id,
    sender: await getHostname(),
    startedAt: new Date().toISOString(),
    files: await Promise.all(
      entries.map(async (e) => ({
        name: e.name,
        relPath: e.relPath,
        size: e.size,
        sha256: e.size < 50 * 1024 * 1024 ? await sha256File(e.sourcePath) : undefined,
      }))
    ),
    totalBytes,
  };

  await postJson(peer.ip, port, "/v1/manifest", manifest);

  // 2. Stream file frames
  const url = `http://${peer.ip}:${port}/v1/transfer?id=${id}`;
  await new Promise<void>((resolve, reject) => {
    const req = http.request(
      url,
      {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        timeout: 0,
      },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            resolve();
          } else {
            reject(new Error(`Transfer failed: HTTP ${res.statusCode} ${body}`));
          }
        });
      }
    );
    req.on("error", reject);

    let sent = 0;
    let idx = 0;

    function sendNext(): void {
      if (idx >= entries.length) {
        req.end();
        return;
      }
      const entry = entries[idx++];
      const header = Buffer.from(
        JSON.stringify({
          name: entry.name,
          path: entry.relPath,
          size: entry.size,
        }),
        "utf8"
      );
      const lenBuf = Buffer.alloc(4);
      lenBuf.writeUInt32BE(header.length, 0);
      req.write(lenBuf);
      req.write(header);

      const stream = fs.createReadStream(entry.sourcePath);
      stream.on("data", (chunk) => {
        sent += (chunk as Buffer).length;
        onProgress?.(sent, totalBytes);
      });
      stream.on("end", () => sendNext());
      stream.on("error", (err) => {
        req.destroy(err);
        reject(err);
      });
      stream.pipe(req, { end: false });
    }

    sendNext();
  });

  return {
    id,
    received: entries.length,
    failed: 0,
    inboxDir: "",
    errors: [],
  };
}

/** A file to send that is already in memory (e.g. from a browser upload). */
export interface BufferEntry {
  name: string;
  relPath: string;
  data: Buffer;
}

/**
 * Sends in-memory buffers to a peer. Used by the web drop zone where the
 * browser provides File blobs rather than local filesystem paths.
 */
export async function sendBuffers(
  peer: Peer,
  buffers: BufferEntry[],
  port: number = DEFAULT_PORT,
  onProgress?: (sent: number, total: number) => void
): Promise<TransferResult> {
  const id = randomUUID();
  const totalBytes = buffers.reduce((a, b) => a + b.data.length, 0);

  const manifest: TransferManifest = {
    id,
    sender: await getHostname(),
    startedAt: new Date().toISOString(),
    files: buffers.map((b) => ({
      name: b.name,
      relPath: b.relPath,
      size: b.data.length,
    })),
    totalBytes,
  };
  await postJson(peer.ip, port, "/v1/manifest", manifest);

  const url = `http://${peer.ip}:${port}/v1/transfer?id=${id}`;
  await new Promise<void>((resolve, reject) => {
    const req = http.request(
      url,
      {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        timeout: 0,
      },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            resolve();
          } else {
            reject(new Error(`Transfer failed: HTTP ${res.statusCode} ${body}`));
          }
        });
      }
    );
    req.on("error", reject);

    let sent = 0;
    let idx = 0;
    function sendNext(): void {
      if (idx >= buffers.length) {
        req.end();
        return;
      }
      const b = buffers[idx++];
      const header = Buffer.from(
        JSON.stringify({ name: b.name, path: b.relPath, size: b.data.length }),
        "utf8"
      );
      const lenBuf = Buffer.alloc(4);
      lenBuf.writeUInt32BE(header.length, 0);
      req.write(lenBuf);
      req.write(header);
      req.write(b.data);
      sent += b.data.length;
      onProgress?.(sent, totalBytes);
      sendNext();
    }
    sendNext();
  });

  return { id, received: buffers.length, failed: 0, inboxDir: "", errors: [] };
}

/** Sends plain text to a peer's clipboard (no file transfer). */
export async function sendText(
  peer: Peer,
  text: string,
  port: number = DEFAULT_PORT
): Promise<void> {
  const data = Buffer.from(JSON.stringify({ text }), "utf8");
  await new Promise<void>((resolve, reject) => {
    const req = http.request(
      `http://${peer.ip}:${port}/v1/text`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": data.length,
        },
        timeout: 10000,
      },
      (res) => {
        res.resume();
        res.on("end", () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            resolve();
          } else {
            reject(new Error(`Text sync failed: HTTP ${res.statusCode}`));
          }
        });
      }
    );
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("Text sync timed out")));
    req.write(data);
    req.end();
  });
}

async function postJson(
  ip: string,
  port: number,
  route: string,
  body: unknown
): Promise<void> {
  const data = Buffer.from(JSON.stringify(body), "utf8");
  await new Promise<void>((resolve, reject) => {
    const req = http.request(
      `http://${ip}:${port}${route}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": data.length,
        },
        timeout: 10000,
      },
      (res) => {
        let resp = "";
        res.on("data", (c) => (resp += c));
        res.on("end", () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            resolve();
          } else {
            reject(new Error(`Manifest failed: HTTP ${res.statusCode} ${resp}`));
          }
        });
      }
    );
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("Manifest request timed out")));
    req.write(data);
    req.end();
  });
}

async function getHostname(): Promise<string> {
  try {
    const os = await import("node:os");
    return os.hostname();
  } catch {
    return "unknown";
  }
}

/** Health-check a peer's deskdrop server. */
export async function pingPeer(
  peer: Peer,
  port: number = DEFAULT_PORT
): Promise<{ ok: boolean; info?: unknown; error?: string }> {
  return new Promise((resolve) => {
    const req = http.get(
      `http://${peer.ip}:${port}/v1/health`,
      { timeout: 5000 },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => {
          try {
            resolve({ ok: res.statusCode === 200, info: JSON.parse(body) });
          } catch {
            resolve({ ok: res.statusCode === 200, info: body });
          }
        });
      }
    );
    req.on("error", (err) => resolve({ ok: false, error: err.message }));
    req.on("timeout", () => {
      req.destroy();
      resolve({ ok: false, error: "timeout" });
    });
  });
}
