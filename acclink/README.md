# AccLink

One tray app + dashboard for your whole Tailscale mesh:

- **Devices** — every machine on your tailnet, online/offline, Taildrop file send, ping
- **KVM** — one keyboard/mouse across 3 machines (this laptop = Deskflow server, both Dells = clients). Each Dell's own keyboard still works locally.
- **Sync** — Syncthing folder sync status across the mesh (real-time + catch-up after sleep/offline, works over any network via Tailscale)

## Requirements (this machine)

- Tailscale connected
- Deskflow installed (`winget install Deskflow.Deskflow`)
- Python 3.13 + `pystray pywebview requests pillow`
- Syncthing (`winget install Syncthing.Syncthing`)

## Install

```powershell
cd C:\Users\<you>\acclink
powershell -ExecutionPolicy Bypass -File install.ps1
pythonw C:\Users\<you>\acclink\acclink.py
```

## KVM setup (one time)

1. In AccLink → **KVM** tab, enter this machine's name + the two Dell screen names and their Tailscale IPs → **Save layout**
2. **Start KVM** — port 24800 opens here
3. On each Dell: install Deskflow, run as Client with server address = this laptop's Tailscale IP (`<this-laptop-tailscale-ip>`). AccLink writes a ready-made `deskflow-client-<name>.conf` per machine in `%APPDATA%\AccLink\` — or use the Deskflow GUI client mode.
4. Move mouse off screen edge to glide to the next machine. Each Dell's built-in keyboard/touchpad keeps working locally.

> Both Dells must have **unique** screen names — Deskflow can't tell two machines both named `dell` apart.

## Sync setup

Syncthing does the heavy lifting (P2P, encrypted, catches up after offline/sleep). In AccLink → **Sync** tab you'll see folders/devices once Syncthing is running. To pair a new device: open Syncthing on it, accept the device ID shown in the panel, share folders.

## Files

- `acclink.py` — backend + tray + webview window
- `ui.html` — dashboard UI
- `%APPDATA%\AccLink\` — generated Deskflow configs, icon
