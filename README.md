# deskdrop

**Drag & drop files between KVM-shared PCs over Tailscale.**

Deskdrop fixes the gap that [Deskflow](https://deskflow.org)/Barrier/KVM software
share mouse and keyboard across machines but **do not share file clipboard
contents or drag-drop operations**. With deskdrop running on each PC, copying
a file on one machine and pasting on the other "just works" — and you get a CLI,
a web dashboard, and a drag-drop drop zone on top.

```text
PC-A (DESKTOP-LPBEEV1)  ◄──Tailscale──►  PC-B (LAPTOP-GR8O4HNL)
  deskdrop serve                        deskdrop serve
  Ctrl+C a file  ─────────────────────►  Ctrl+V pastes it here
```

## Why this exists

When you share mouse/keyboard with Deskflow, the cursor moves seamlessly between
screens — but the OS clipboard does **not** follow. Ctrl+C on PC-A copies a file
reference that only exists on PC-A's filesystem; Ctrl+V on PC-B pastes nothing
(or a broken path). Dragging a file to the screen edge kills the drag operation
because the source OS owns it.

deskdrop bridges that gap by:

1. **Watching the clipboard** on each machine (text + file lists).
2. **Transferring file bytes** peer-to-peer over the Tailscale mesh (WireGuard,
   so it's encrypted end-to-end and works across the internet, not just LAN).
3. **Setting the destination clipboard** to the received files so Ctrl+V works.

## Features

| Feature | Command / URL | Status |
| ------- | ------------- | ------ |
| File clipboard sync (Ctrl+C → Ctrl+V) | `deskdrop sync` | ✅ |
| Text clipboard sync | `deskdrop sync` | ✅ |
| CLI file transfer | `deskdrop send <peer> <path>` | ✅ |
| Web dashboard | `http://<tailscale-ip>:47819/` | ✅ |
| Drag-drop drop zone | `http://<tailscale-ip>:47819/drop` | ✅ |
| Peer auto-discovery | `deskdrop peers` | ✅ (via `tailscale status`) |
| Health check | `deskdrop ping <peer>` | ✅ |

## Install

```bash
npm install -g deskdrop
# or run from source:
git clone https://github.com/<you>/deskdrop.git
cd deskdrop && npm install && npm run build
```

Requires **Node.js ≥ 18** and **Tailscale** installed + logged in on each PC.

## Quick start

On **both** PCs:

```bash
# Start the receiver + dashboard (runs in foreground; use a service/pm2 for prod)
deskdrop serve
```

On PC-A, send a file to PC-B:

```bash
deskdrop peers                 # list online peers
deskdrop send LAPTOP-GR8O4HNL "C:\Users\me\Desktop\report.pdf"
```

On PC-B, the file lands in `~/.deskdrop/inbox/<transfer-id>/` **and is placed on
the clipboard automatically** — just Ctrl+V in Explorer to paste it wherever you
want.

### Continuous clipboard sync (the "it just works" mode)

```bash
deskdrop sync --peer LAPTOP-GR8O4HNL
```

Leave this running. Now:

- Copy a **file** on PC-A → it transfers and appears on PC-B's clipboard.
- Copy **text** on PC-A → same text appears on PC-B's clipboard.
- Copy on PC-B → syncs back to PC-A (run `deskdrop sync` on both, or just one
  direction — see [Bidirectional sync](#bidirectional-sync)).

## Commands

```text
deskdrop serve [--port N] [--inbox DIR] [--no-clipboard]
deskdrop send <peer> <path...> [--port N] [--allow-offline]
deskdrop peers [--online]
deskdrop ping <peer> [--port N]
deskdrop clipboard read | text | write <text> | files
deskdrop sync [--peer NAME] [--interval MS] [--port N] [--inbox DIR]
deskdrop dashboard [--port N]        # alias for serve
deskdrop --help
```

## Web dashboard

With `deskdrop serve` running, open `http://<tailscale-ip>:47819/`:

- **Peers panel** — live list of online Tailscale peers.
- **Send panel** — type a peer + paths, or "Send clipboard files".
- **Recent transfers** — history of received/sent transfers.

The **drop zone** at `/drop` is a drag-and-drop target: drag files into it, enter
a peer, hit send. The browser reads the file bytes and forwards them through the
local deskdrop server to the peer.

## How it works

### Transfer protocol

- Each PC runs an HTTP server on port `47819` bound to `0.0.0.0` (reachable via
  its Tailscale IP).
- `POST /v1/manifest` — sender declares the transfer (id, file list, sizes, hashes).
- `POST /v1/transfer?id=...` — sender streams length-prefixed frames:
  `[4-byte BE headerLen][JSON header][file bytes]` per file.
- Receiver writes files to `~/.deskdrop/inbox/<id>/` (path-traversal-safe) and
  sets the clipboard to the received files.
- `POST /v1/text` — plain-text clipboard sync (no file bytes).

### Peer discovery

Peers are discovered from `tailscale status --json` at runtime — no hardcoded
IPs. This fixes the common problem where Tailscale IPs change on reconnect and
old configs (like static `net use` mappings) break. When multiple peers share a
hostname (a device that reconnected and got a new IP), the online one is preferred.

### Clipboard access (cross-platform)

No native npm modules — shells out to platform tooling:

| OS | Text | File list |
| -- | ---- | --------- |
| Windows | `powershell Get-Clipboard -Raw` / `Set-Clipboard` | `System.Windows.Forms.Clipboard` FileDropList (paths passed via temp file to avoid escaping bugs) |
| Linux | `xclip` / `xsel` | `xclip -t text/uri-list` |
| macOS | `pbpaste` / `pbcopy` | `osascript` NSPasteboard file URLs |

## Bidirectional sync

Run `deskdrop sync` on **both** PCs, each targeting the other:

```bash
# PC-A
deskdrop sync --peer LAPTOP-GR8O4HNL
# PC-B
deskdrop sync --peer DESKTOP-LPBEEV1
```

Each side watches its own clipboard and pushes changes to the peer. The
receiver sets its own clipboard on arrival. A simple hash-based change detector
prevents echo loops (it only sends when the clipboard content changes).

> **Note:** True OS-level drag-and-drop *across the Deskflow screen boundary* is
> not possible without a kernel-level driver — the drag operation is owned by
> the source OS and dies at the screen edge. deskdrop's clipboard sync + drop
> zone provide the practical equivalent: copy on one side, paste on the other.

## Auto-start on boot (Windows)

Deskdrop ships a portable PowerShell script that starts `serve` + `sync` at
logon via Windows Task Scheduler:

```powershell
# One-time install (run as the user, no admin needed):
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\deskdrop-autostart.ps1 -Install

# Start deskdrop now without rebooting:
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\deskdrop-autostart.ps1

# Remove the scheduled task:
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\deskdrop-autostart.ps1 -Uninstall
```

The script auto-detects the deskdrop CLI and the first online Tailscale peer.
Override with env vars before running:

```powershell
$env:DESKDROP_PEER = "LAPTOP-GR8O4HNL"   # peer to sync clipboard with
$env:DESKDROP_PORT = "47819"            # port (default)
```

Logs are written to `~/.deskdrop/logs/` (`serve.out.log`, `sync.out.log`,
`autostart.log`).

## Security

- All traffic rides the **Tailscale WireGuard mesh** — encrypted end-to-end.
- The deskdrop HTTP server binds to `0.0.0.0` but is only reachable on Tailscale
  IPs (and localhost). It does **not** expose a port to the public internet
  unless you explicitly publish it.
- Path-traversal protection on received files (`safeJoin` rejects `..`).
- No authentication in v0.1 — rely on Tailscale ACLs. Add a shared-secret header
  in a future release for defense-in-depth.

## Development

```bash
npm install
npm run build      # tsc → dist/
npm run typecheck  # tsc --noEmit
npm run dev        # tsx watch src/cli.ts
node dist/cli.js --help
```

## Project layout

```text
src/
  cli.ts               # commander CLI entry
  server.ts            # HTTP server (transfer receiver + dashboard + drop zone)
  peers.ts             # Tailscale peer discovery (tailscale status --json)
  clipboard/
    index.ts           # cross-platform clipboard read/write (text + files)
  transfer/
    index.ts           # chunked file transfer protocol (sendFiles/sendBuffers/sendText)
```

## License

MIT
