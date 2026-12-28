# deskdrop

**Drag & drop files between KVM-shared PCs over Tailscale.**

Deskdrop fixes the gap that [Deskflow](https://deskflow.org)/Barrier/KVM software
share mouse and keyboard across machines but **do not share file clipboard
contents or drag-drop operations**. With deskdrop running on each PC, copying
a file on one machine and pasting on the other "just works" — and you get a CLI,
a web dashboard, and a drag-drop drop zone on top.

```text
PC-A (DESKTOP-NAME)  ◄──Tailscale──►  PC-B (LAPTOP-NAME)
  deskdrop serve                     deskdrop serve
  Ctrl+C a file  ──────────────────►  Ctrl+V pastes it here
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
| **Corner drag-drop** (drag files to a screen corner → sends to peer) | `deskdrop corner` | ✅ Windows |
| File clipboard sync (Ctrl+C → Ctrl+V) | `deskdrop sync` | ✅ |
| Text clipboard sync | `deskdrop sync` | ✅ |
| CLI file transfer | `deskdrop send <peer> <path>` | ✅ |
| Web dashboard | `http://<tailscale-ip>:47819/` | ✅ |
| Browser drop zone | `http://<tailscale-ip>:47819/drop` | ✅ |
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
deskdrop send LAPTOP-NAME "C:\Users\me\Desktop\report.pdf"
```

On PC-B, the file lands in `~/.deskdrop/inbox/<transfer-id>/` **and is placed on
the clipboard automatically** — just Ctrl+V in Explorer to paste it wherever you
want.

### Continuous clipboard sync (the "it just works" mode)

```bash
deskdrop sync --peer LAPTOP-NAME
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
deskdrop corner [--peer NAME] [--inset PX] [--size PX] [--corners tl,tr,bl,br]
deskdrop dashboard [--port N]        # alias for serve
deskdrop --help
```

## Corner drag-drop (Windows) — the "drag through the corner" mode

This is the closest thing to true drag-and-drop across a Deskflow/KVM boundary.
It uses the same technique Deskflow itself used before removing its broken
built-in drag-drop (PR #8569): a small **OLE drop-target window** that Windows
hands the dragged file list to directly.

### How it works

1. `deskdrop corner` launches a tiny native WinForms agent
   (`native/CornerDropZone.exe`, compiled from `native/CornerDropZone.cs` with
   the .NET Framework `csc.exe` that ships with Windows — no extra install).
2. The agent stays **hidden** and polls the mouse. Only when it detects a drag
   in progress (left button held + cursor moved > 8px) does it reveal **four
   semi-transparent drop zones**, one inset ~160px from each screen corner.
3. Each zone is a Windows OLE drop target (`AllowDrop`). When you drag files
   over a zone it highlights cyan; on release, Windows delivers the file list
   via `IDataObject`/`CF_HDROP` — the same mechanism Explorer uses.
4. The agent POSTs the paths to the local deskdrop server
   (`POST /api/corner-drop`), which resolves the peer and streams the files
   over Tailscale. The peer's deskdrop server writes them to its inbox and
   sets its clipboard — **Ctrl+V on the other PC pastes them**.

### Usage

```bash
# On PC-A (the machine you drag FROM). deskdrop serve must be running.
deskdrop corner --peer LAPTOP-NAME
# or let it auto-pick the first online peer:
deskdrop corner
```

Then: **drag any file(s) toward a screen corner, hold, and release inside the
corner zone.** The zones are inset far enough from the edge that they appear
*before* Deskflow switches screens — so you don't lose the drag at the
boundary. Push past the zone to the very edge if you actually want Deskflow to
switch instead.

### Tuning

| Flag | Default | Meaning |
| ---- | ------- | ------- |
| `--inset` | 160 | px distance from the screen corner to the zone |
| `--size` | 160 | px width/height of each zone |
| `--corners` | `tl,tr,bl,br` | which corners are active (e.g. `bl,br` for bottom corners only) |
| `--peer` | (first online) | target peer hostname/IP |

If Deskflow switches screens before the zone appears, increase `--inset`. If
the zones feel too far from the corner, decrease it. The zones only show while
dragging, so they never clutter the desktop.

### Why not the screen edge?

Deskflow owns the screen edge — when the cursor crosses it, the drag operation
dies because the source OS still owns it. The corner zones sit *inside* the
screen, so the drop completes on the source PC before Deskflow's switch
threshold is reached. This is the same reason Deskflow's old implementation
used a "dummy window positioned under the cursor when the cursor went to the
edge of the screen."

> **Windows dragging (moving app windows across machines)** is a separate,
> much larger problem — it requires serializing window state and recreating it
> on the target. Only proprietary tools like Mouse Without Borders attempt it.
> deskdrop's corner mode handles **files** (the common case). Window dragging
> is not yet supported.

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
deskdrop sync --peer LAPTOP-NAME
# PC-B
deskdrop sync --peer DESKTOP-NAME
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
$env:DESKDROP_PEER = "LAPTOP-NAME"   # peer to sync clipboard with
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

## Related: AccLink (Tailscale mesh control panel)

[`acclink/`](acclink) is a companion tool in this repo: a Python tray app +
local dashboard for managing the rest of a Tailscale mesh that deskdrop
doesn't cover — device list and Taildrop send, Deskflow (KVM) setup across
machines, and Syncthing folder-sync status. deskdrop solves the one gap
Deskflow leaves (clipboard/drag-drop doesn't follow the cursor); AccLink is
the control panel for everything else in the same mesh. See
[`acclink/README.md`](acclink/README.md) for setup. It's an earlier,
less-polished companion project — no tests or CI yet, unlike the TypeScript
tool above.

## License

MIT
