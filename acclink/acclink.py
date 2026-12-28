# AccLink — unified Tailscale + Deskflow (KVM) + Syncthing control panel
# Tray app + local dashboard. No cloud, everything stays on your tailnet.

import json
import os
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import xml.etree.ElementTree as ET
from pathlib import Path

BASE = Path(__file__).resolve().parent
CONF_DIR = Path(os.environ.get("APPDATA", BASE)) / "AccLink"
CONF_DIR.mkdir(parents=True, exist_ok=True)

TAILSCALE_EXE = r"C:\Program Files\Tailscale\tailscale.exe"
DESKFLOW_CORE = r"C:\Program Files\Deskflow\deskflow-core.exe"
DESKFLOW_PORT = 24800
SYNCTHING_API = "http://127.0.0.1:8384"
SYNCTHING_CONFIG = Path(os.path.expandvars(r"%LOCALAPPDATA%\Syncthing\config.xml"))

KVM_SERVER_SETTINGS = CONF_DIR / "deskflow-server-settings.conf"
KVM_SERVER_LAYOUT = CONF_DIR / "kvm-server.conf"
KVM_STATE_FILE = CONF_DIR / "kvm-state.json"

_deskflow_proc = None


def _syncthing_exe():
    candidates = [
        r"C:\Program Files\Syncthing\syncthing.exe",
        os.path.expandvars(r"%LOCALAPPDATA%\Syncthing\syncthing.exe"),
    ]
    winget = Path(os.path.expandvars(
        r"%LOCALAPPDATA%\Microsoft\WinGet\Packages"))
    if winget.is_dir():
        candidates += [str(p) for p in winget.glob(
            "Syncthing.Syncthing*/**/syncthing.exe")]
    for c in candidates:
        if Path(c).exists():
            return c
    return shutil.which("syncthing")


def _run(cmd, timeout=15):
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout,
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        return r.stdout.strip(), r.stderr.strip(), r.returncode
    except Exception as e:
        return "", str(e), -1


def _tailscale(*args):
    return _run([TAILSCALE_EXE, *args])


# ---------------------------------------------------------------- Tailscale
def get_devices():
    out, err, rc = _tailscale("status", "--json")
    if rc != 0 or not out:
        return {"ok": False, "error": err or "tailscale not running", "devices": []}
    try:
        data = json.loads(out)
    except Exception:
        return {"ok": False, "error": "bad tailscale status", "devices": []}
    self_ip = ""
    try:
        self_ip = data.get("Self", {}).get("TailscaleIPs", [""])[0]
    except Exception:
        pass
    devs = []
    peers = data.get("Peer", {})
    for key, p in peers.items():
        devs.append({
            "name": p.get("HostName") or p.get("DNSName", "").rstrip("."),
            "ip": (p.get("TailscaleIPs") or [""])[0],
            "online": p.get("Online", False),
            "os": p.get("OS", ""),
            "lastSeen": p.get("LastSeen", ""),
        })
    devs.sort(key=lambda d: (not d["online"], d["name"]))
    return {"ok": True, "self_ip": self_ip, "devices": devs}


def ping_device(ip):
    out, _, _ = _tailscale("ping", "--c", "1", "--timeout", "3s", ip)
    m = re.search(r"pong from .* in (\S+)", out) or re.search(r"in (\d+\.\d+\w+)", out)
    return {"ok": bool(m), "latency": m.group(1) if m else None, "raw": out[-200:]}


def taildrop_send(device, path):
    p = Path(path)
    if not p.exists():
        return {"ok": False, "error": "file not found"}
    out, err, rc = _tailscale("file", "cp", str(p), f"{device}:", timeout=120)
    return {"ok": rc == 0, "out": out[-300:], "err": err[-300:]}


# ------------------------------------------------------------------ Deskflow
def _port_open(port=DESKFLOW_PORT, host="127.0.0.1", t=1.5):
    try:
        socket.create_connection((host, port), timeout=t).close()
        return True
    except Exception:
        return False


def _kvm_connections():
    out, _, _ = _run(["netstat", "-an"], timeout=10)
    conns = []
    for line in out.splitlines():
        if f":{DESKFLOW_PORT}" in line and "ESTABLISHED" in line:
            parts = line.split()
            if len(parts) >= 3:
                conns.append(parts[1].rsplit(":", 1)[0])
    return sorted(set(conns))


def get_kvm():
    running = _port_open()
    return {
        "server_listening": running,
        "clients_connected": _kvm_connections() if running else [],
        "daemon_running": bool(subprocess.run(
            ["tasklist", "/FI", "IMAGENAME eq deskflow-core.exe"],
            capture_output=True, text=True).stdout.count("deskflow-core")),
        "app_running": any(p.name().lower().startswith("deskflow")
                           for p in _processes()),
    }


def _processes():
    out, _, _ = _run(["tasklist"], timeout=10)
    procs = []
    for line in out.splitlines()[3:]:
        name = line.split()[0] if line.split() else ""
        if name:
            procs.append(type("P", (), {"name": lambda s, n=name: n})())
    return procs


def _write(path, text):
    path.write_text(text, encoding="utf-8")


def _load_kvm_state():
    try:
        return json.loads(KVM_STATE_FILE.read_text())
    except Exception:
        return {"server_name": "", "client_names": ["", ""], "client_ips": ["", ""]}


def kvm_configure(server_name, client_names, client_ips):
    """Write Deskflow server settings + layout; clients connect to this machine."""
    KVM_STATE_FILE.write_text(json.dumps({
        "server_name": server_name,
        "client_names": client_names,
        "client_ips": client_ips,
    }))
    screens = [server_name] + [c for c in client_names if c]
    lines = ["section: links"]
    # linear layout: server in middle-left, clients extend right/left
    for i, s in enumerate(screens):
        lines.append(f"\t{s}:")
        if i > 0:
            lines.append(f"\t\tleft = {screens[i-1]}")
        if i < len(screens) - 1:
            lines.append(f"\t\tright = {screens[i+1]}")
    lines.append("end\n\nsection: options\nend")
    _write(KVM_SERVER_LAYOUT, "\n".join(lines) + "\n")

    internal = "\n".join(
        [f"screens\\{i+1}\\name={s}" for i, s in enumerate(screens)]
        + [f"screens\\size={len(screens)}", "hotkeys\\size=0"])
    settings = f"""[internalConfig]
{internal}

[core]
coreMode=2
computerName={server_name}
port=24800

[server]
externalConfig=true
externalConfigFile={KVM_SERVER_LAYOUT.as_posix()}
clipboardSize=10
switchDelay=250

[security]
tlsEnabled=false
checkPeerFingerprints=false
"""
    _write(KVM_SERVER_SETTINGS, settings)

    # client configs for each Dell
    client_confs = {}
    for name, ip in zip(client_names, client_ips):
        cname = name.strip()
        if not cname or not ip.strip():
            continue
        cconf = CONF_DIR / f"deskflow-client-{cname}.conf"
        _write(cconf, f"""[core]
coreMode=1
computerName={cname}
port=24800

[client]
remoteHost={ip.strip()}

[security]
tlsEnabled=false
checkPeerFingerprints=false
""")
        client_confs[cname] = str(cconf)

    return {"ok": True, "server_settings": str(KVM_SERVER_SETTINGS),
            "server_layout": str(KVM_SERVER_LAYOUT), "client_configs": client_confs}


def kvm_start():
    global _deskflow_proc
    if not KVM_SERVER_SETTINGS.exists():
        return {"ok": False, "error": "configure KVM first (screen names + client IPs)"}
    if _port_open():
        return {"ok": True, "msg": "already running"}
    if not Path(DESKFLOW_CORE).exists():
        return {"ok": False, "error": "deskflow-core.exe not found"}
    _deskflow_proc = subprocess.Popen(
        [DESKFLOW_CORE, "server", "--settings", str(KVM_SERVER_SETTINGS), "--new-instance"],
        creationflags=getattr(subprocess, "DETACHED_PROCESS", 0) |
        getattr(subprocess, "CREATE_NO_WINDOW", 0))
    time.sleep(1.2)
    return {"ok": _port_open(), "msg": "started" if _port_open() else "started but port not open yet"}


def kvm_stop():
    global _deskflow_proc
    _run(["taskkill", "/IM", "deskflow-core.exe", "/F"], timeout=10)
    _deskflow_proc = None
    return {"ok": True}


# ------------------------------------------------------------------ Syncthing
def _syncthing_key():
    try:
        tree = ET.parse(SYNCTHING_CONFIG)
        return (tree.getroot().findtext("gui/apikey")
                or tree.getroot().findtext(".//apikey") or "")
    except Exception:
        return ""


def _syncthing_api(path, method="GET", body=None):
    import urllib.request
    key = _syncthing_key()
    if not key:
        return None, "syncthing not configured"
    req = urllib.request.Request(SYNCTHING_API + path, method=method)
    req.add_header("X-API-Key", key)
    if body is not None:
        req.add_header("Content-Type", "application/json")
        body = json.dumps(body).encode()
    try:
        with urllib.request.urlopen(req, timeout=5) as r:
            return json.loads(r.read().decode() or "null"), None
    except Exception as e:
        return None, str(e)


def get_sync():
    data, err = _syncthing_api("/rest/system/status")
    if data is None:
        return {"running": False, "error": err}
    nodes, _ = _syncthing_api("/rest/cluster/nodes")
    folders_cfg, _ = _syncthing_api("/rest/config/folders")
    folders = []
    if folders_cfg:
        for f in folders_cfg:
            fid = f.get("id")
            st, _ = _syncthing_api(f"/rest/db/status?folder={fid}")
            folders.append({
                "id": fid,
                "label": f.get("label") or fid,
                "path": f.get("path", ""),
                "state": (st or {}).get("state", "?"),
                "needBytes": (st or {}).get("needBytes", 0),
                "globalBytes": (st or {}).get("globalBytes", 0),
                "localBytes": (st or {}).get("localBytes", 0),
            })
    devices = []
    if nodes:
        for n in nodes:
            devices.append({
                "name": n.get("name", ""),
                "id": n.get("deviceID", "")[:7],
                "online": n.get("online", False),
                "address": n.get("address", ""),
            })
    return {
        "running": True,
        "myID": data.get("myID", "")[:7],
        "uptime": data.get("uptime", 0),
        "guiAddress": data.get("guiAddress", ""),
        "folders": folders,
        "devices": devices,
    }


def syncthing_start():
    exe = _syncthing_exe()
    if not exe:
        return {"ok": False, "error": "syncthing.exe not found - install via winget Syncthing.Syncthing"}
    subprocess.Popen([exe], creationflags=getattr(subprocess, "DETACHED_PROCESS", 0))
    return {"ok": True}


def open_syncthing():
    import webbrowser
    key = _syncthing_key()
    webbrowser.open(f"{SYNCTHING_API}/?key={key}" if key else SYNCTHING_API)
    return {"ok": True}


# ------------------------------------------------------------------- js_api
class Api:
    def get_devices(self):
        return get_devices()

    def ping_device(self, ip):
        return ping_device(ip)

    def pick_file(self):
        import webview
        res = webview.windows[0].create_file_dialog(webview.OPEN_DIALOG)
        return res[0] if res else None

    def taildrop_send(self, device, path):
        return taildrop_send(device, path)

    def get_kvm(self):
        return get_kvm()

    def get_kvm_config(self):
        return _load_kvm_state()

    def kvm_configure(self, server_name, client_names, client_ips):
        return kvm_configure(server_name, client_names, client_ips)

    def kvm_start(self):
        return kvm_start()

    def kvm_stop(self):
        return kvm_stop()

    def get_sync(self):
        return get_sync()

    def syncthing_start(self):
        return syncthing_start()

    def open_syncthing(self):
        return open_syncthing()


# --------------------------------------------------------------------- tray
def make_icon():
    from PIL import Image, ImageDraw
    img = Image.new("RGBA", (64, 64), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle([4, 4, 60, 60], radius=14, fill=(56, 189, 248, 255))
    d.text((22, 14), "A", fill=(10, 10, 10, 255))
    p = CONF_DIR / "icon.png"
    img.save(p)
    return str(p)


def main():
    import pystray
    import webview

    api = Api()
    icon_path = make_icon()

    def open_dashboard(icon=None, item=None):
        webview.create_window("AccLink", str(BASE / "ui.html"), js_api=api,
                              width=980, height=680, min_size=(820, 560))
        webview.start()

    def toggle_kvm(icon=None, item=None):
        if get_kvm()["server_listening"]:
            kvm_stop()
        else:
            kvm_start()

    def quit_app(icon=None, item=None):
        kvm_stop()
        icon.stop()

    menu = pystray.Menu(
        pystray.MenuItem("Open Dashboard", open_dashboard, default=True),
        pystray.MenuItem("KVM Start/Stop", toggle_kvm),
        pystray.MenuItem("Quit", quit_app),
    )
    tray = pystray.Icon("acclink", icon_path, "AccLink", menu)

    threading.Thread(target=lambda: (time.sleep(1.5), open_dashboard()), daemon=True).start()
    tray.run()


if __name__ == "__main__":
    main()
