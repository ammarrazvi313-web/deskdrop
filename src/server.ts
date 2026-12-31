/**
 * deskdrop HTTP server.
 *
 * Endpoints:
 *   GET  /v1/health          — liveness + version
 *   GET  /v1/peers           — list Tailscale peers (for dashboard)
 *   POST /v1/manifest        — receive transfer manifest (pre-register)
 *   POST /v1/transfer?id=... — receive file frames
 *   GET  /                   — web dashboard (HTML)
 *   GET  /drop               — drag-drop drop zone (HTML)
 *   GET  /api/transfers      — recent transfers (JSON)
 *   POST /api/send           — dashboard-triggered send {peer, paths[]}
 */
import * as http from "node:http";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { listPeers, selfIp } from "./peers.js";
import {
  expandPaths,
  sendFiles,
  sendBuffers,
  DEFAULT_PORT,
  type TransferManifest,
  type BufferEntry,
} from "./transfer/index.js";
import { readClipboard, writeFileList, writeText, clipboardSupported } from "./clipboard/index.js";

export interface ServerOptions {
  port?: number;
  /** Directory where received files land */
  inboxDir?: string;
  /** Auto-set clipboard to received files */
  autoClipboard?: boolean;
  /** Host to bind (default 0.0.0.0 so Tailscale IPs can reach it) */
  host?: string;
}

interface PendingTransfer {
  manifest: TransferManifest;
  inboxDir: string;
  received: number;
  failed: number;
  errors: string[];
}

export interface RunningServer {
  port: number;
  inboxDir: string;
  close: () => Promise<void>;
  pending: Map<string, PendingTransfer>;
  history: TransferManifest[];
}

const VERSION = "0.2.0";

export async function startServer(opts: ServerOptions = {}): Promise<RunningServer> {
  const port = opts.port ?? DEFAULT_PORT;
  const host = opts.host ?? "0.0.0.0";
  const inboxDir =
    opts.inboxDir ?? path.join(os.homedir(), ".deskdrop", "inbox");
  await fsp.mkdir(inboxDir, { recursive: true });

  const pending = new Map<string, PendingTransfer>();
  const history: TransferManifest[] = [];

  const server = http.createServer(async (req, res) => {
    try {
      // Robust URL parsing: `new URL()` can throw "Invalid URL" for unusual
      // req.url values (absolute-form URLs from proxies, malformed encodings,
      // missing Host header). Fall back to manual path/query extraction so the
      // handler never 500s just because of URL parsing.
      let url: URL;
      try {
        url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      } catch {
        url = parseUrlFallback(req.url ?? "/", req.headers.host);
      }
      const route = url.pathname;

      // CORS for dashboard fetch from file:// or other origins
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");
      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      if (route === "/v1/health" && req.method === "GET") {
        return json(res, 200, {
          ok: true,
          version: VERSION,
          host: os.hostname(),
          selfIp: await selfIp(),
          inboxDir,
          clipboard: clipboardSupported(),
        });
      }

      if (route === "/v1/peers" && req.method === "GET") {
        const peers = await listPeers(false, true);
        return json(res, 200, { self: await selfIp(), peers });
      }

      // Plain-text clipboard sync: peer sends text, we set our clipboard to it.
      if (route === "/v1/text" && req.method === "POST") {
        const body = await readBody(req);
        const { text } = JSON.parse(body) as { text: string };
        if (typeof text === "string") {
          try { await writeText(text); } catch { /* best-effort */ }
        }
        return json(res, 200, { ok: true });
      }

      if (route === "/v1/manifest" && req.method === "POST") {
        const body = await readBody(req);
        const manifest = JSON.parse(body) as TransferManifest;
        const dir = path.join(inboxDir, sanitize(manifest.id));
        await fsp.mkdir(dir, { recursive: true });
        pending.set(manifest.id, {
          manifest,
          inboxDir: dir,
          received: 0,
          failed: 0,
          errors: [],
        });
        return json(res, 200, { ok: true, inboxDir: dir });
      }

      if (route === "/v1/transfer" && req.method === "POST") {
        const id = url.searchParams.get("id") ?? "";
        const p = pending.get(id);
        if (!p) {
          // Drain body to avoid hanging, then 404
          req.resume();
          return json(res, 404, { error: "unknown transfer id" });
        }
        await receiveFrames(req, p);
        history.unshift(p.manifest);
        if (history.length > 50) history.pop();
        pending.delete(id);
        // Auto-set clipboard to received files
        if (opts.autoClipboard !== false) {
          try {
            const files = await collectFiles(p.inboxDir);
            if (files.length > 0) await writeFileList(files);
          } catch {
            // best-effort
          }
        }
        return json(res, 200, {
          ok: true,
          received: p.received,
          failed: p.failed,
          inboxDir: p.inboxDir,
          errors: p.errors,
        });
      }

      // Dashboard routes
      if (route === "/" && req.method === "GET") {
        return html(res, DASHBOARD_HTML);
      }
      if (route === "/drop" && req.method === "GET") {
        return html(res, DROPZONE_HTML);
      }
      if (route === "/api/transfers" && req.method === "GET") {
        return json(res, 200, { history, pending: [...pending.values()] });
      }
      if (route === "/api/clipboard" && req.method === "GET") {
        const content = await readClipboard();
        return json(res, 200, content);
      }
      if (route === "/api/send" && req.method === "POST") {
        const body = JSON.parse(await readBody(req));
        const { peer, paths } = body as { peer: string; paths: string[] };
        if (!peer || !Array.isArray(paths) || paths.length === 0) {
          return json(res, 400, { error: "peer and paths[] required" });
        }
        const { resolvePeer } = await import("./peers.js");
        const target = await resolvePeer(peer);
        const entries = await expandPaths(paths);
        // Fire-and-forget with progress logged to console; return immediately
        sendFiles(target, entries, port).then((r) => {
          console.log(`[deskdrop] sent ${r.received} files to ${target.hostName}`);
        }).catch((e) => console.error(`[deskdrop] send failed:`, e));
        return json(res, 202, { ok: true, peer: target.hostName, files: entries.length });
      }

      // Browser drop-zone upload: raw bytes + ?peer=&name= query params.
      // The local server forwards the bytes to the target peer.
      if (route === "/api/upload" && req.method === "POST") {
        const peerName = url.searchParams.get("peer") ?? "";
        const name = url.searchParams.get("name") ?? "upload.bin";
        if (!peerName) return json(res, 400, { error: "peer query param required" });
        const { resolvePeer } = await import("./peers.js");
        const target = await resolvePeer(peerName);
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const data = Buffer.concat(chunks);
        const entry: BufferEntry = { name, relPath: name, data };
        const r = await sendBuffers(target, [entry], port);
        return json(res, 200, { ok: true, peer: target.hostName, received: r.received });
      }

      // Corner drop-zone agent: receives dragged file paths from the native
      // WinForms agent and forwards them to the target peer.
      // Body: { paths: string[], peer?: string }  (peer empty = first online peer)
      if (route === "/api/corner-drop" && req.method === "POST") {
        const body = JSON.parse(await readBody(req));
        const { paths, peer } = body as { paths?: string[]; peer?: string };
        if (!Array.isArray(paths) || paths.length === 0) {
          return json(res, 400, { error: "paths[] required" });
        }
        const { resolvePeer, listPeers } = await import("./peers.js");
        let target;
        if (peer && peer.trim().length > 0) {
          target = await resolvePeer(peer);
        } else {
          const online = await listPeers(false, true);
          if (online.length === 0) {
            return json(res, 503, { error: "no online Tailscale peers" });
          }
          target = online[0];
        }
        const entries = await expandPaths(paths);
        const r = await sendFiles(target, entries, port);
        return json(res, 200, {
          ok: true,
          peer: target.hostName,
          peerIp: target.ip,
          received: r.received,
        });
      }

      return json(res, 404, { error: "not found" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[deskdrop] ${req.method} ${req.url} -> ${msg}`);
      return json(res, 500, { error: msg });
    }
  });

  // Handle listen errors (e.g. EADDRINUSE) gracefully instead of crashing
  server.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      console.error(`[deskdrop] port ${port} already in use — is another deskdrop running?`);
      process.exit(1);
    }
    console.error(`[deskdrop] server error:`, err);
    process.exit(1);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;

  console.log(`[deskdrop] listening on http://${host}:${actualPort}`);
  console.log(`[deskdrop] inbox: ${inboxDir}`);
  const ip = await selfIp();
  if (ip) {
    console.log(`[deskdrop] reachable at http://${ip}:${actualPort}`);
    console.log(`[deskdrop] dashboard: http://${ip}:${actualPort}/`);
    console.log(`[deskdrop] drop zone:  http://${ip}:${actualPort}/drop`);
  }

  return {
    port: actualPort,
    inboxDir,
    pending,
    history,
    close: () =>
      new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

// ---------------------------------------------------------------------------
// Frame receiver
// ---------------------------------------------------------------------------

async function receiveFrames(
  req: http.IncomingMessage,
  p: PendingTransfer
): Promise<void> {
  let buffer = Buffer.alloc(0);

  for await (const chunk of req) {
    buffer = Buffer.concat([buffer, chunk as Buffer]);

    // Parse as many complete frames as possible
    while (true) {
      if (buffer.length < 4) break;
      const headerLen = buffer.readUInt32BE(0);
      if (buffer.length < 4 + headerLen) break;
      const headerBuf = buffer.subarray(4, 4 + headerLen);
      const header = JSON.parse(headerBuf.toString("utf8")) as {
        name: string;
        path: string;
        size: number;
      };
      const totalNeeded = 4 + headerLen + header.size;
      if (buffer.length < totalNeeded) break;

      const fileBuf = buffer.subarray(4 + headerLen, totalNeeded);
      const dest = safeJoin(p.inboxDir, header.path || header.name);
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      await fsp.writeFile(dest, fileBuf);
      p.received++;

      buffer = buffer.subarray(totalNeeded);
    }
  }
}

function safeJoin(base: string, rel: string): string {
  const resolved = path.resolve(base, rel);
  if (!resolved.startsWith(path.resolve(base))) {
    throw new Error(`path traversal blocked: ${rel}`);
  }
  return resolved;
}

function sanitize(id: string): string {
  return id.replace(/[^a-zA-Z0-9-]/g, "");
}

/**
 * Fallback URL parser for when `new URL()` throws. Extracts pathname and
 * searchParams from a raw req.url string without requiring a valid base.
 */
function parseUrlFallback(rawUrl: string, host?: string): URL {
  // If rawUrl is already absolute (proxy absolute-form), try it directly.
  try {
    return new URL(rawUrl);
  } catch {
    // fall through
  }
  // Split path and query manually.
  const qIndex = rawUrl.indexOf("?");
  const pathname = qIndex >= 0 ? rawUrl.slice(0, qIndex) : rawUrl;
  const search = qIndex >= 0 ? rawUrl.slice(qIndex) : "";
  const base = `http://${host ?? "localhost"}`;
  try {
    return new URL(pathname + search, base);
  } catch {
    // Last resort: construct a minimal URL object with just pathname/search.
    const fake = new URL("http://localhost/");
    fake.pathname = pathname;
    fake.search = search;
    return fake;
  }
}

async function collectFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(d: string) {
    const entries = await fsp.readdir(d, { withFileTypes: true });
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) await walk(full);
      else if (e.isFile()) out.push(full);
    }
  }
  await walk(dir);
  return out;
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

function json(res: http.ServerResponse, code: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(data);
}

function html(res: http.ServerResponse, body: string): void {
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(body);
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

// ---------------------------------------------------------------------------
// Dashboard HTML (embedded, no build step)
// ---------------------------------------------------------------------------

const DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>deskdrop — KVM file bridge</title>
<style>
  :root{color-scheme:dark;--bg:#0b0f14;--card:#12181f;--line:#1f2937;--fg:#e5e7eb;--mut:#9ca3af;--acc:#22d3ee;--ok:#34d399;--warn:#fbbf24}
  *{box-sizing:border-box}body{margin:0;font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:var(--bg);color:var(--fg)}
  header{padding:16px 20px;border-bottom:1px solid var(--line);display:flex;gap:12px;align-items:center}
  h1{font-size:16px;margin:0;color:var(--acc)}
  .pill{font-size:11px;padding:2px 8px;border:1px solid var(--line);border-radius:99px;color:var(--mut)}
  main{display:grid;grid-template-columns:1fr 1fr;gap:16px;padding:16px;max-width:1100px;margin:0 auto}
  .card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px}
  .card h2{font-size:13px;margin:0 0 10px;color:var(--mut);text-transform:uppercase;letter-spacing:.05em}
  table{width:100%;border-collapse:collapse;font-size:12px}
  th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line)}
  th{color:var(--mut);font-weight:600}
  .online{color:var(--ok)}.offline{color:var(--warn)}
  button{background:var(--acc);color:#000;border:0;border-radius:6px;padding:6px 12px;font:inherit;cursor:pointer;font-weight:600}
  button.ghost{background:transparent;color:var(--acc);border:1px solid var(--acc)}
  input[type=text]{background:#0b0f14;border:1px solid var(--line);color:var(--fg);border-radius:6px;padding:6px 8px;font:inherit;width:100%}
  .row{display:flex;gap:8px;align-items:center;margin-bottom:8px}
  .log{max-height:220px;overflow:auto;font-size:12px}
  .log div{padding:4px 0;border-bottom:1px solid var(--line);color:var(--mut)}
  .log b{color:var(--fg)}
  a{color:var(--acc)}
  @media(max-width:800px){main{grid-template-columns:1fr}}
</style>
</head>
<body>
<header>
  <h1>deskdrop</h1>
  <span class="pill" id="self">…</span>
  <span class="pill">v0.2.0</span>
  <span style="flex:1"></span>
  <a href="/drop" target="_blank">open drop zone</a>
</header>
<main>
  <section class="card">
    <h2>Tailscale peers</h2>
    <div id="peers">loading…</div>
  </section>
  <section class="card">
    <h2>Send files</h2>
    <div class="row"><input id="peer" type="text" list="peerlist" placeholder="peer hostname or IP"/><datalist id="peerlist"></datalist></div>
    <div class="row"><input id="paths" type="text" placeholder="C:\\path\\to\\file  (space separated)"/></div>
    <div class="row"><button onclick="send()">Send</button><button class="ghost" onclick="sendClipboard()">Send clipboard files</button></div>
    <div id="sendStatus" style="font-size:12px;color:var(--mut)"></div>
  </section>
  <section class="card" style="grid-column:1/-1">
    <h2>Recent transfers</h2>
    <div class="log" id="history">…</div>
  </section>
</main>
<script>
const $=s=>document.querySelector(s);
async function j(u,o){const r=await fetch(u,o);return r.json()}
async function refresh(){
  try{
    const d=await j('/v1/peers');
    $('#self').textContent='self: '+(d.self||'?');
    $('#peers').innerHTML='<table><tr><th>host</th><th>ip</th><th>os</th><th>status</th></tr>'+
      d.peers.map(p=>'<tr><td>'+p.hostName+'</td><td>'+p.ip+'</td><td>'+p.os+'</td><td class="'+(p.online?'online':'offline')+'">'+(p.online?'online':'offline')+'</td></tr>').join('')+'</table>';
    // Populate peer datalist (autocomplete) — only online peers
    $('#peerlist').innerHTML=d.peers.filter(p=>p.online).map(p=>'<option value="'+p.hostName+'">'+p.ip+'</option>').join('');
  }catch(e){$('#peers').textContent='error: '+e.message}
  try{
    const d=await j('/api/transfers');
    $('#history').innerHTML=d.history.map(m=>'<div><b>'+m.sender+'</b> → '+m.files.length+' files, '+(m.totalBytes/1024).toFixed(1)+' KB — '+m.startedAt+'</div>').join('')||'<div>no transfers yet</div>';
  }catch(e){}
}
async function send(){
  const peer=$('#peer').value.trim(), paths=$('#paths').value.trim().split(/\\s+/).filter(Boolean);
  if(!peer||!paths.length){$('#sendStatus').textContent='need peer + paths';return}
  $('#sendStatus').textContent='sending…';
  const r=await j('/api/send',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({peer,paths})});
  $('#sendStatus').textContent=JSON.stringify(r);
}
async function sendClipboard(){
  const c=await j('/api/clipboard');
  if(c.kind==='files'){$('#paths').value=c.paths.join(' ');await send()}
  else $('#sendStatus').textContent='clipboard has no files (kind='+c.kind+')';
}
refresh();setInterval(refresh,5000);
</script>
</body></html>`;

const DROPZONE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>deskdrop drop zone</title>
<style>
  :root{color-scheme:dark;--bg:#0b0f14;--card:#12181f;--line:#1f2937;--fg:#e5e7eb;--mut:#9ca3af;--acc:#22d3ee;--ok:#34d399}
  *{box-sizing:border-box}body{margin:0;font:14px/1.5 ui-monospace,Menlo,Consolas,monospace;background:var(--bg);color:var(--fg);display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100vh}
  h1{font-size:18px;color:var(--acc);margin:0 0 8px}
  p{color:var(--mut);margin:0 0 24px;text-align:center;max-width:480px}
  #zone{width:440px;min-height:180px;border:2px dashed var(--acc);border-radius:14px;display:flex;align-items:center;justify-content:center;font-size:16px;color:var(--mut);transition:.15s;padding:16px;text-align:center}
  #zone.over{background:rgba(34,211,238,.1);border-color:var(--ok);color:var(--fg)}
  #peer{margin-top:20px;width:440px}
  input,button{background:#0b0f14;border:1px solid var(--line);color:var(--fg);border-radius:6px;padding:8px;font:inherit}
  button{background:var(--acc);color:#000;border:0;font-weight:600;cursor:pointer}
  #log{margin-top:16px;width:440px;max-height:240px;overflow:auto;font-size:12px;color:var(--mut)}
  .staged{margin-top:8px;font-size:12px;color:var(--ok)}
</style>
</head>
<body>
<h1>deskdrop</h1>
<p>Drop files here to send them to the peer over Tailscale. Files land on the other PC and are placed on its clipboard automatically (ready to Ctrl+V).</p>
<div id="zone">drop files here</div>
<div id="peer"><input id="peerIn" type="text" list="peerlist" placeholder="select a peer" style="width:100%"/><datalist id="peerlist"></datalist></div>
<div class="staged" id="staged"></div>
<button onclick="sendAll()" style="margin-top:12px">Send all staged files</button>
<div id="log"></div>
<script>
let staged=[];
const zone=document.getElementById('zone'),log=document.getElementById('log'),stagedEl=document.getElementById('staged');
function add(m){const d=document.createElement('div');d.textContent=m;log.prepend(d)}
function renderStaged(){
  if(!staged.length){stagedEl.textContent='';return}
  const files=staged.filter(f=>f.size>0||!f.name.endsWith('/'));
  const dirs=staged.filter(f=>f.size===0&&f.name.endsWith('/'));
  let msg='staged: '+staged.length+' item(s)';
  if(dirs.length)msg+=' ('+dirs.length+' director'+(dirs.length>1?'ies':'y')+' skipped — browsers can\'t read folder contents)';
  stagedEl.textContent=msg;
}
// Load peers into datalist + check deskdrop health
fetch('/v1/peers').then(r=>r.json()).then(async d=>{
  const online=d.peers.filter(p=>p.online);
  document.getElementById('peerlist').innerHTML=online.map(p=>'<option value="'+p.hostName+'">'+p.ip+'</option>').join('');
  if(online.length)document.getElementById('peerIn').value=online[0].hostName;
  // Check deskdrop health on each online peer
  for(const p of online){
    try{
      const h=await fetch('http://'+p.ip+':47819/v1/health',{signal:AbortSignal.timeout(3000)});
      if(h.ok){add('✓ '+p.hostName+' deskdrop is running')}
      else{add('⚠ '+p.hostName+' deskdrop not responding (is deskdrop serve running?)')}
    }catch(e){add('⚠ '+p.hostName+' deskdrop unreachable — start it with deskdrop serve')}
  }
}).catch(()=>{});
zone.addEventListener('dragover',e=>{e.preventDefault();zone.classList.add('over')});
zone.addEventListener('dragleave',()=>zone.classList.remove('over'));
zone.addEventListener('drop',e=>{
  e.preventDefault();zone.classList.remove('over');
  const items=[...e.dataTransfer.items];
  const files=[];
  const dirs=[];
  for(const item of items){
    if(item.kind==='file'){
      const f=item.getAsFile();
      if(f){
        // Detect directories: webkitRelativePath is set for folder drops,
        // or the entry is a directory (size 0 and name has trailing / or is a known dir pattern)
        if(item.webkitGetAsEntry&&item.webkitGetAsEntry().isDirectory){
          dirs.push(f.name);
        }else{
          files.push(f);
        }
      }
    }
  }
  // Also check dataTransfer.files for any that snuck through
  for(const f of e.dataTransfer.files){
    if(!files.includes(f)&&!dirs.includes(f.name))files.push(f);
  }
  if(dirs.length)add('⚠ skipped '+dirs.length+' folder(s): '+dirs.slice(0,5).join(', ')+(dirs.length>5?'…':''));
  if(files.length){staged=staged.concat(files);renderStaged();add('staged '+files.length+' file(s)')}
  if(!files.length&&!dirs.length)add('nothing dropped');
});
async function sendAll(){
  const peer=document.getElementById('peerIn').value.trim();
  if(!peer){add('set a peer first');return}
  const sendable=staged.filter(f=>f.size>0);
  if(!sendable.length){add('no files to send (all were folders or empty)');return}
  if(sendable.length>20)add('⚠ sending '+sendable.length+' files — this may take a while');
  for(const f of sendable){
    add('sending '+f.name+' ('+(f.size/1024).toFixed(1)+'KB) to '+peer+'…');
    try{
      const buf=await f.arrayBuffer();
      const r=await fetch('/api/upload?peer='+encodeURIComponent(peer)+'&name='+encodeURIComponent(f.name),{method:'POST',headers:{'Content-Type':'application/octet-stream'},body:buf});
      const j=await r.json();
      add(j.ok?('✓ sent '+f.name):('✗ '+JSON.stringify(j)));
    }catch(e){add('✗ '+f.name+': '+e.message)}
  }
  staged=[];renderStaged();
}
</script>
</body></html>`;
