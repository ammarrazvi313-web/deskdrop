#!/usr/bin/env node
/**
 * deskdrop — drag & drop files between KVM-shared PCs over Tailscale.
 *
 * Commands:
 *   deskdrop serve [--port N] [--inbox DIR] [--no-clipboard]   run receiver+dashboard
 *   deskdrop send <peer> <path...> [--port N]                   send files to a peer
 *   deskdrop peers [--online]                                   list Tailscale peers
 *   deskdrop clipboard [read|write <text>|sync]                 clipboard helpers
 *   deskdrop sync [--interval MS] [--peer NAME]                 continuous clipboard sync daemon
 *   deskdrop dashboard [--port N]                               alias for serve (dashboard only)
 *   deskdrop ping <peer>                                        check a peer's deskdrop server
 */
import { Command } from "commander";
import { startServer, type RunningServer } from "./server.js";
import { listPeers, resolvePeer, tailscaleAvailable, selfIp } from "./peers.js";
import { expandPaths, sendFiles, sendText, pingPeer, DEFAULT_PORT } from "./transfer/index.js";
import { statSync } from "node:fs";
import {
  readClipboard,
  readText,
  writeText,
  clipboardSupported,
} from "./clipboard/index.js";

const program = new Command();
program
  .name("deskdrop")
  .description("Drag & drop files between KVM-shared PCs over Tailscale")
  .version("0.1.2");

let server: RunningServer | null = null;

/** Check if a deskdrop server is already responding on the given port. */
async function isServerRunning(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/health`, {
      signal: AbortSignal.timeout(2000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function ensureServer(opts: { port?: number; inbox?: string; clipboard?: boolean }): Promise<RunningServer> {
  if (server) return server;
  const port = opts.port ?? DEFAULT_PORT;
  // Don't start a duplicate server if one is already running on this port
  // (e.g. `deskdrop serve` is running alongside `deskdrop sync`).
  if (await isServerRunning(port)) {
    console.log(`[deskdrop] server already running on port ${port}, reusing`);
    // Return a stub — we don't own it, just need the sync loop to proceed
    return {
      port,
      inboxDir: opts.inbox ?? "",
      pending: new Map(),
      history: [],
      close: async () => {},
    };
  }
  server = await startServer({
    port: opts.port,
    inboxDir: opts.inbox,
    autoClipboard: opts.clipboard,
  });
  return server;
}

// ---------------------------------------------------------------------------
// serve / dashboard
// ---------------------------------------------------------------------------

program
  .command("serve")
  .description("Run the deskdrop receiver + web dashboard")
  .option("-p, --port <n>", "port to listen on", String(DEFAULT_PORT))
  .option("--inbox <dir>", "inbox directory for received files")
  .option("--no-clipboard", "do not auto-set clipboard on received files")
  .action(async (opts) => {
    const port = parseInt(opts.port, 10);
    await ensureServer({ port, inbox: opts.inbox, clipboard: opts.clipboard });
    // Keep alive
    process.on("SIGINT", async () => {
      console.log("\n[deskdrop] shutting down…");
      if (server) await server.close();
      process.exit(0);
    });
    await new Promise(() => {}); // run forever
  });

program
  .command("dashboard")
  .description("Alias for `serve` (opens the web dashboard)")
  .option("-p, --port <n>", "port", String(DEFAULT_PORT))
  .action(async (opts) => {
    await program.commands.find((c) => c.name() === "serve")!.parseAsync([
      "node",
      "deskdrop",
      "serve",
      "--port",
      opts.port,
    ]);
  });

// ---------------------------------------------------------------------------
// send
// ---------------------------------------------------------------------------

program
  .command("send")
  .description("Send files to a Tailscale peer")
  .argument("<peer>", "peer hostname or IP")
  .argument("<paths...>", "file or directory paths to send")
  .option("-p, --port <n>", "remote deskdrop port", String(DEFAULT_PORT))
  .option("--allow-offline", "allow sending to offline peers")
  .action(async (peer, paths, opts) => {
    if (!(await tailscaleAvailable())) {
      console.error("Tailscale CLI not found. Install Tailscale and log in.");
      process.exit(1);
    }
    const target = await resolvePeer(peer, opts.allowOffline);
    console.log(`Sending to ${target.hostName} (${target.ip})…`);
    const entries = await expandPaths(paths);
    if (entries.length === 0) {
      console.error("No files found in the given paths.");
      process.exit(1);
    }
    const total = entries.reduce((a, e) => a + e.size, 0);
    console.log(`${entries.length} file(s), ${(total / 1024 / 1024).toFixed(2)} MB`);

    // Ensure a local receiver is running so the peer can also reach us if needed
    const port = parseInt(opts.port, 10);
    const result = await sendFiles(target, entries, port, (sent, tot) => {
      const pct = tot ? Math.round((sent / tot) * 100) : 0;
      process.stdout.write(`\r  ${pct}% (${(sent / 1024 / 1024).toFixed(1)}/${(tot / 1024 / 1024).toFixed(1)} MB)   `);
    });
    process.stdout.write("\n");
    console.log(`Done. Sent ${result.received} file(s) to ${target.hostName}.`);
    console.log(`On ${target.hostName}, files are in ~/.deskdrop/inbox/ and on the clipboard — Ctrl+V to paste.`);
  });

// ---------------------------------------------------------------------------
// peers
// ---------------------------------------------------------------------------

program
  .command("peers")
  .description("List Tailscale peers")
  .option("--online", "only show online peers")
  .action(async (opts) => {
    if (!(await tailscaleAvailable())) {
      console.error("Tailscale CLI not found.");
      process.exit(1);
    }
    const self = await selfIp();
    console.log(`Self: ${self ?? "(no tailscale IP)"}`);
    const peers = await listPeers(false, opts.online);
    if (peers.length === 0) {
      console.log("No peers found.");
      return;
    }
    for (const p of peers) {
      const status = p.online ? "online " : "offline";
      console.log(
        `  ${p.hostName.padEnd(24)} ${p.ip.padEnd(16)} ${p.os.padEnd(8)} ${status}`
      );
    }
  });

// ---------------------------------------------------------------------------
// ping
// ---------------------------------------------------------------------------

program
  .command("ping")
  .description("Check whether a peer is running deskdrop")
  .argument("<peer>", "peer hostname or IP")
  .option("-p, --port <n>", "port", String(DEFAULT_PORT))
  .action(async (peer, opts) => {
    const target = await resolvePeer(peer, true);
    const port = parseInt(opts.port, 10);
    process.stdout.write(`Pinging ${target.hostName} (${target.ip}:${port})… `);
    const r = await pingPeer(target, port);
    if (r.ok) {
      console.log("OK");
      console.log(JSON.stringify(r.info, null, 2));
    } else {
      console.log(`FAIL — ${r.error}`);
      console.log("Is `deskdrop serve` running on that machine?");
      process.exit(1);
    }
  });

// ---------------------------------------------------------------------------
// clipboard
// ---------------------------------------------------------------------------

const clipboardCmd = program.command("clipboard").description("Clipboard helpers");

clipboardCmd
  .command("read")
  .description("Read current clipboard (text or file list)")
  .action(async () => {
    const c = await readClipboard();
    console.log(JSON.stringify(c, null, 2));
  });

clipboardCmd
  .command("text")
  .description("Read clipboard as plain text")
  .action(async () => {
    const t = await readText();
    process.stdout.write(t);
    if (!t.endsWith("\n")) process.stdout.write("\n");
  });

clipboardCmd
  .command("write")
  .description("Write text to clipboard")
  .argument("<text...>", "text to write")
  .action(async (parts) => {
    await writeText(parts.join(" "));
    console.log("clipboard set");
  });

clipboardCmd
  .command("files")
  .description("List file paths currently on the clipboard")
  .action(async () => {
    const c = await readClipboard();
    if (c.kind === "files") {
      for (const p of c.paths) console.log(p);
    } else {
      console.log(`(clipboard holds ${c.kind}, no files)`);
    }
  });

// ---------------------------------------------------------------------------
// sync (continuous clipboard sync daemon)
// ---------------------------------------------------------------------------

program
  .command("sync")
  .description("Continuously sync clipboard (text + files) with a peer")
  .option("--peer <name>", "target peer hostname/IP (default: first online peer)")
  .option("--interval <ms>", "poll interval in ms", "1500")
  .option("--port <n>", "deskdrop port", String(DEFAULT_PORT))
  .option("--inbox <dir>", "inbox directory")
  .action(async (opts) => {
    if (!clipboardSupported()) {
      console.error("Clipboard access not supported on this platform.");
      process.exit(1);
    }
    // Start local receiver so we can also receive
    const port = parseInt(opts.port, 10);
    await ensureServer({ port, inbox: opts.inbox, clipboard: true });

    let targetName = opts.peer;
    if (!targetName) {
      const peers = await listPeers(false, true);
      if (peers.length === 0) {
        console.error("No online Tailscale peers. Specify --peer.");
        process.exit(1);
      }
      targetName = peers[0].hostName;
    }
    const target = await resolvePeer(targetName);
    console.log(`[deskdrop sync] watching clipboard → ${target.hostName} (${target.ip})`);
    console.log(`[deskdrop sync] interval ${opts.interval}ms. Ctrl+C to stop.`);

    const interval = parseInt(opts.interval, 10);
    let lastHash = "";

    async function tick() {
      try {
        const c = await readClipboard();
        const sig =
          c.kind === "text"
            ? `text:${c.text.slice(0, 200)}`
            : c.kind === "files"
              ? `files:${c.paths.join("|")}`
              : "empty";
        if (sig === lastHash || c.kind === "empty") return;
        lastHash = sig;

        if (c.kind === "text") {
          await sendText(target, c.text, port);
          console.log(`[deskdrop sync] sent text (${c.text.length} chars)`);
        } else if (c.kind === "files") {
          const existing = c.paths.filter((p) => {
            try { statSync(p); return true; } catch { return false; }
          });
          if (existing.length === 0) return;
          const entries = await expandPaths(existing);
          await sendFiles(target, entries, port);
          console.log(`[deskdrop sync] sent ${entries.length} file(s)`);
        }
      } catch (e) {
        console.error(`[deskdrop sync] error:`, e instanceof Error ? e.message : e);
      }
    }

    await tick();
    const timer = setInterval(tick, interval);
    process.on("SIGINT", () => {
      clearInterval(timer);
      console.log("\n[deskdrop sync] stopped");
      process.exit(0);
    });
    await new Promise(() => {});
  });

// ---------------------------------------------------------------------------
// corner (native drag-capture agent)
// ---------------------------------------------------------------------------

program
  .command("corner")
  .description("Launch the native corner drag-capture agent (Windows). Reveals drop zones at screen corners while dragging files.")
  .option("-p, --port <n>", "deskdrop server port", String(DEFAULT_PORT))
  .option("--peer <name>", "target peer hostname/IP (default: first online peer)")
  .option("--inset <px>", "px inset from screen corner", "160")
  .option("--size <px>", "px size of each drop zone", "160")
  .option("--corners <list>", "corners: tl,tr,bl,br", "tl,tr,bl,br")
  .option("--no-serve", "don't auto-start the deskdrop server")
  .action(async (opts) => {
    if (process.platform !== "win32") {
      console.error("The corner drag-capture agent is currently Windows-only (uses WinForms OLE drop targets).");
      console.error("On Linux/macOS, use `deskdrop sync` for clipboard-based transfer.");
      process.exit(1);
    }

    const { spawn, spawnSync } = await import("node:child_process");
    const { existsSync, mkdirSync } = await import("node:fs");
    const { join, dirname } = await import("node:path");
    const { fileURLToPath } = await import("node:url");

    // Locate native dir relative to this module
    const here = dirname(fileURLToPath(import.meta.url));
    const nativeDir = join(here, "..", "native");
    const exePath = join(nativeDir, "CornerDropZone.exe");
    const csPath = join(nativeDir, "CornerDropZone.cs");

    // Ensure server is running so the agent can POST to it
    let port = parseInt(opts.port, 10);
    if (!opts.serve) {
      // assume server already running on this port
    } else {
      // Check if server is up; if not, start it
      const http = await import("node:http");
      const alive = await new Promise<boolean>((resolve) => {
        const req = http.get(`http://127.0.0.1:${port}/v1/health`, { timeout: 1500 }, (res) => {
          res.resume();
          resolve(res.statusCode === 200);
        });
        req.on("error", () => resolve(false));
        req.on("timeout", () => { req.destroy(); resolve(false); });
      });
      if (!alive) {
        console.log("[deskdrop] server not running — starting it on port", port);
        // Start server in-process (don't await; keep it alive alongside agent)
        await ensureServer({ port, clipboard: true });
      }
    }

    // Compile the C# agent if the exe is missing or older than the .cs
    if (!existsSync(exePath)) {
      console.log("[deskdrop] compiling CornerDropZone.exe…");
      const cscCandidates = [
        "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe",
        "C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe",
      ];
      let csc: string | null = null;
      for (const c of cscCandidates) if (existsSync(c)) { csc = c; break; }
      if (!csc) {
        console.error("csc.exe not found. Install .NET Framework 4.x or compile manually:");
        console.error(`  ${cscCandidates[0]} /target:winexe /reference:System.dll,System.Windows.Forms.dll,System.Drawing.dll /out:CornerDropZone.exe CornerDropZone.cs`);
        process.exit(1);
      }
      mkdirSync(nativeDir, { recursive: true });
      const res = spawnSync(csc, [
        "/target:winexe",
        "/reference:System.dll",
        "/reference:System.Windows.Forms.dll",
        "/reference:System.Drawing.dll",
        "/out:" + exePath,
        csPath,
      ], { stdio: "inherit" });
      if (res.status !== 0 || !existsSync(exePath)) {
        console.error("Compilation failed.");
        process.exit(1);
      }
      console.log("[deskdrop] compiled:", exePath);
    }

    // Launch the agent (detached, GUI app)
    const args = [String(port), opts.peer ?? "", opts.inset, opts.size, opts.corners];
    console.log("[deskdrop] launching corner agent:", exePath, args.join(" "));
    console.log("[deskdrop] drag files to a screen corner while holding the mouse button — release to send to", opts.peer || "first online peer");
    const child = spawn(exePath, args, { detached: true, stdio: "ignore" });
    child.unref();

    // Keep the CLI alive if we started the server in-process
    if (server) {
      process.on("SIGINT", async () => {
        if (server) await server.close();
        process.exit(0);
      });
      await new Promise(() => {});
    } else {
      console.log("[deskdrop] agent running in background. Ctrl+C here won't stop it — close it from Task Manager or re-run with the agent focused.");
    }
  });

// ---------------------------------------------------------------------------

program.parseAsync().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
